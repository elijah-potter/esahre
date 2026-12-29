/** A stable PR identity across GitHub tabs, including Files and Checks. */
export function prUrl(url: string): string | null {
  if (!URL.canParse(url)) return null
  const { origin, pathname } = new URL(url)
  const match = /^\/[\w-]+\/[\w.-]+\/pull\/[1-9]\d*(?=\/|$)/.exec(pathname)
  return origin === 'https://github.com' && match ? origin + match[0] : null
}

export const batchLimit = 25

export function prListRepo(url: string): string | null {
  if (!URL.canParse(url)) return null
  const { origin, pathname } = new URL(url)
  const match = /^(\/[\w-]+\/[\w.-]+)\/pulls\/?$/.exec(pathname)
  return origin === 'https://github.com' && match ? (origin + match[1]).toLowerCase() : null
}

export function prListUrl(url: string): string | null {
  const repo = prListRepo(url)
  return repo ? `${repo}/pulls` : null
}

export type ListState = 'idle' | 'queued' | 'submitting' | 'running' | 'complete' | 'failed'
export type BatchReply = { states: Record<string, ListState>; queued?: number; message?: string }

export const canQueue = (state: ListState) => state === 'idle' || state === 'failed' || state === 'submitting'

/** Local settings. The worker never passes this object to a GitHub page. */
export interface Settings {
  api: string
  web: string
  key: string
  model: string
  effort: string
  speed?: string
  prompt?: string
  triagePrompt?: string
}

export const defaultReviewPrompt = 'Review this PR for simplicity and verifiability.'
export const defaultTriagePrompt = 'Triage all open PRs in the repository linked below.'
export const actionsDiagnosisPrompt =
  'Diagnose the GH Actions run on the PR linked below. If a problem is discovered, offer to fix it. Describe your plan for doing so.'
export const defaultPromptFor = (url: string) => (prListUrl(url) ? defaultTriagePrompt : defaultReviewPrompt)
const customPrompt = (prompt?: string) => (prompt?.trim() ? prompt : '')
export type ReviewOptions = Pick<Settings, 'model' | 'effort' | 'speed' | 'prompt'>

export function reviewRequest(url: string, { model, effort, speed, prompt }: ReviewOptions) {
  return {
    input: `${customPrompt(prompt) || defaultPromptFor(url)}\n\n${url}`,
    ...(model && { model }),
    ...((effort || speed) && {
      model_options: {
        ...(effort && { reasoning: { effort } }),
        ...(speed && { service_tier: speed === 'normal' ? null : speed }),
      },
    }),
  }
}

export const efforts = ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']

/** Per-review override of the saved model, effort and speed. Empty values keep the saved default. */
export type ReviewChoice = Pick<Settings, 'model' | 'effort' | 'speed'>

export function reviewChoice(value: unknown): ReviewChoice {
  const fields = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  const text = (key: string) => (typeof fields[key] === 'string' ? (fields[key] as string).trim() : '')
  const model = text('model').slice(0, 200)
  const effort = text('effort')
  const speed = text('speed')
  return {
    model,
    effort: efforts.includes(effort) ? effort : '',
    speed: Object.hasOwn(speeds, speed) ? speed : '',
  }
}

export const speeds = { '': 'Hermes default', normal: 'Normal', priority: 'Fast (Priority)', ultrafast: 'Ultrafast' }

export function isLocal(address: string): boolean {
  return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(address).hostname)
}

function serverBase(value: string, label: string): string {
  const address = value.trim()
  if (!URL.canParse(address)) throw new Error(`Enter a complete ${label} URL.`)
  const url = new URL(address)
  if (url.protocol !== 'https:' && !(isLocal(address) && url.protocol === 'http:')) {
    throw new Error(`Use HTTPS for the ${label} or HTTP on localhost.`)
  }
  if (url.username || url.password || /[?#]/.test(address)) {
    throw new Error(`Remove credentials, queries and fragments from the ${label} URL.`)
  }
  return url.href.replace(/\/+$/, '')
}

export function settings(fields: Settings): Settings {
  const api = serverBase(fields.api, 'API').replace(/\/v1$/, '')
  const web = serverBase(fields.web, 'Web UI')
  const key = fields.key.trim()
  if (!/^[!-~]+$/.test(key)) throw new Error('Enter the Hermes API server key without spaces or control characters.')
  if (!efforts.includes(fields.effort)) throw new Error('Select a supported thinking effort.')
  const speed = fields.speed || ''
  if (!Object.hasOwn(speeds, speed)) throw new Error('Select a supported model speed.')
  const prompt = customPrompt(fields.prompt)
  const triagePrompt = customPrompt(fields.triagePrompt)
  return {
    api,
    web,
    key,
    model: fields.model.trim(),
    effort: fields.effort,
    ...(speed && { speed }),
    ...(prompt && { prompt }),
    ...(triagePrompt && { triagePrompt }),
  }
}

export function hostPattern(api: string): string {
  const { protocol, hostname, port } = new URL(api)
  return `${protocol}//${hostname}:${port || (protocol === 'https:' ? '443' : '80')}/*`
}

export function previousPermissions({ api, web }: Pick<Settings, 'api' | 'web'>): string[] {
  const origins = new Set([hostPattern(api)])
  if (isLocal(web)) origins.add(hostPattern(web))
  return [...origins]
}

export type SourceTab = { id: number; windowId: number; pinned: boolean; splitViewId?: number }

/** Chrome places the new tab on the right. Hermes routes saved chats by their session ID. */
export function splitOptions(tab: SourceTab, web: string, session: string) {
  if ((tab.splitViewId ?? -1) !== -1) throw new Error('Separate the current split before opening this session.')
  return {
    url: `${web}/#/${encodeURIComponent(session)}`,
    splitWithTabId: tab.id,
    windowId: tab.windowId,
    pinned: tab.pinned,
    active: true,
  }
}

export type SavedSettings = Settings & { scope: string }
export type Action = 'review' | 'again' | 'status' | 'open' | 'settings' | 'models'

/** Public model list. Never include pricing or provider metadata. */
export type ModelsReply = { models: string[] }

/** Public view only. Never include the API key, server response metadata or tool calls. */
export type View =
  | { phase: 'idle' }
  | { phase: 'running' | 'failed' | 'retry'; message: string }
  | { phase: 'complete'; text: string; savedAt: number }
