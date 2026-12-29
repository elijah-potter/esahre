import { listModels, type Progress, prepareArchivedSession, readRun, startRun } from './hermes.ts'
import {
  type Action,
  type BatchReply,
  batchLimit,
  canQueue,
  defaultPromptFor,
  hostPattern,
  type ListState,
  type ModelsReply,
  prListRepo,
  prListUrl,
  prUrl,
  type ReviewChoice,
  type ReviewOptions,
  reviewChoice,
  type SavedSettings,
  type SourceTab,
  splitOptions,
  type View,
} from './review.ts'

/** Save before and after POST. The tab and the worker can both disappear. */
type Checkpoint =
  | {
      phase: 'queued' | 'submitting'
      key: string
      pr?: string
      options?: ReviewOptions
      sessionId?: string | null
      archiveConfirmed?: boolean
    }
  | { phase: 'running'; runId: string }
  | Extract<Progress, { phase: 'failed' }>
  | (Extract<Progress, { phase: 'complete' }> & { savedAt: number })

const polling = { periodInMinutes: 0.5, persistAcrossSessions: true }
const reviewing = { phase: 'running', message: 'Reviewing…' } as const
const accessDenied = 'Save Settings to allow access to the Hermes API.'
const hasApiAccess = (config: SavedSettings) => chrome.permissions.contains({ origins: [hostPattern(config.api)] })

function reviewView(state?: Checkpoint): View {
  switch (state?.phase) {
    case 'complete':
      return { phase: 'complete', text: state.text, savedAt: state.savedAt }
    case 'queued':
      return { phase: 'running', message: 'Queued for review.' }
    case 'submitting':
      return { phase: 'retry', message: 'Request interrupted. Retry to reconnect.' }
    case 'running':
      return reviewing
    case 'failed':
      return state
    default:
      return { phase: 'idle' }
  }
}

const local = chrome.storage.local
const storageReady = local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
chrome.action.onClicked.addListener(() => void chrome.runtime.openOptionsPage())

async function getConfig(): Promise<SavedSettings | undefined> {
  await storageReady
  return (await local.get('config')).config as SavedSettings | undefined
}

const slotFor = (config: SavedSettings, pr: string) => `${config.scope}:${pr.toLowerCase()}`

async function loadReview(config: SavedSettings, pr: string) {
  const slot = slotFor(config, pr)
  return (await local.get(slot))[slot] as Checkpoint | undefined
}

const saveReview = (config: SavedSettings, pr: string, state: Checkpoint) => local.set({ [slotFor(config, pr)]: state })

function prepareReview(config: SavedSettings, pr: string, state?: Checkpoint, choice?: ReviewChoice) {
  const pending = state?.phase === 'submitting' || state?.phase === 'queued' ? state : undefined
  const { model, effort, speed = '' } = config
  const fallback = defaultPromptFor(pr)
  const prompt = prListUrl(pr) ? config.triagePrompt : config.prompt
  const key = pending?.key ?? crypto.randomUUID()
  return {
    pr: pending?.pr ?? pr,
    key,
    options: {
      model: choice?.model || model,
      effort: choice?.effort || effort,
      speed: choice?.speed || speed,
      prompt: pending ? fallback : (prompt ?? fallback),
      ...pending?.options,
    },
    // Old checkpoints might already have submitted a body without session_id.
    sessionId: pending ? (pending.sessionId ?? null) : `review-${key}`,
    archiveConfirmed: pending?.archiveConfirmed ?? false,
  }
}

async function startReview(
  config: SavedSettings,
  pr: string,
  state?: Checkpoint,
  choice?: ReviewChoice,
): Promise<View> {
  const pending = prepareReview(config, pr, state, choice)
  await saveReview(config, pr, { phase: 'submitting', ...pending })
  if (pending.sessionId && !pending.archiveConfirmed) {
    await prepareArchivedSession(config, pending.sessionId)
    await saveReview(config, pr, { phase: 'submitting', ...pending, archiveConfirmed: true })
  }
  const runId = await startRun(
    { ...config, ...pending.options },
    pending.pr,
    pending.key,
    pending.sessionId ?? undefined,
  )
  await saveReview(config, pr, { phase: 'running', runId })
  await chrome.alarms.create(pr.toLowerCase(), polling)
  return reviewing
}

async function pollReview(config: SavedSettings, pr: string, runId: string): Promise<View> {
  const progress = await readRun(config, runId)
  if (progress.phase === 'running') return progress
  const result = progress.phase === 'complete' ? { ...progress, savedAt: Date.now() } : progress
  await saveReview(config, pr, result)
  return reviewView(result)
}

/** Requests for the same PR share a lock. Only explicitly queued work can start from an alarm. */
async function handle(
  action: Exclude<Action, 'models'> | 'dispatch',
  pr: string,
  tab?: SourceTab,
  choice?: ReviewChoice,
): Promise<View> {
  const config = await getConfig()
  if (action === 'settings' || !config) {
    if (tab && action !== 'status') await chrome.runtime.openOptionsPage()
    return { phase: 'idle' }
  }
  const state = await loadReview(config, pr)
  if (action === 'open') {
    if (!tab || state?.phase !== 'complete') throw new Error('No saved Hermes session. Refresh the page.')
    await chrome.tabs.create(splitOptions(tab, config.web, state.session))
    return reviewView(state)
  }
  const statusOnly = action === 'status' || (action === 'dispatch' && state?.phase !== 'queued')
  if (state?.phase === 'complete' && action !== 'again') return reviewView(state)
  if (statusOnly && state?.phase !== 'running') return reviewView(state)
  if (!(await hasApiAccess(config))) throw new Error(accessDenied)
  if (state?.phase !== 'running') return startReview(config, pr, state, choice)
  if (!statusOnly) return reviewView(state)
  const view = await pollReview(config, pr, state.runId)
  if (tab && view.phase !== 'running') await chrome.alarms.clear(pr.toLowerCase())
  return view
}

// Work queued by an explicit batch click can start after the list tab closes.
chrome.alarms.onAlarm.addListener(({ name: pr }) => {
  if (prUrl(pr) !== pr && prListUrl(pr) !== pr) return
  return navigator.locks
    .request(pr, async () => {
      const view = await handle('dispatch', pr)
      if (view.phase !== 'running') await chrome.alarms.clear(pr)
    })
    .catch(() => {
      /* Keep the checkpoint and try again on the next tick. */
    })
})

async function queueReview(config: SavedSettings, pr: string, index: number, choice?: ReviewChoice) {
  const state = await loadReview(config, pr)
  if (!canQueue(state?.phase ?? 'idle')) return false
  await chrome.alarms.create(pr.toLowerCase(), { ...polling, delayInMinutes: (1 + 2 * index) / 60 })
  await saveReview(config, pr, { phase: 'queued', ...prepareReview(config, pr, state, choice) })
  return true
}

async function batch(prs: string[], enqueue: boolean, choice?: ReviewChoice): Promise<BatchReply> {
  const config = await getConfig()
  if (!config) {
    if (enqueue) await chrome.runtime.openOptionsPage()
    return { states: {}, ...(enqueue && { message: 'Save Hermes settings before starting a batch.' }) }
  }
  let queued = 0
  let failed = 0
  if (enqueue) {
    if (!(await hasApiAccess(config))) return { states: {}, message: accessDenied }
    const results = await Promise.allSettled(
      prs.map((pr, i) => navigator.locks.request(pr.toLowerCase(), () => queueReview(config, pr, i, choice))),
    )
    queued = results.filter((result) => result.status === 'fulfilled' && result.value).length
    failed = results.filter((result) => result.status === 'rejected').length
  }
  const records = (await local.get(prs.map((pr) => slotFor(config, pr)))) as Record<string, Checkpoint | undefined>
  const states = Object.fromEntries<ListState>(prs.map((pr) => [pr, records[slotFor(config, pr)]?.phase ?? 'idle']))
  return {
    states,
    ...(enqueue && { queued }),
    ...(failed && { message: `${failed} could not be queued. Try those PRs again.` }),
  }
}

chrome.runtime.onMessage.addListener((request, sender, respond) => {
  const id = sender.tab?.id
  if (
    sender.id !== chrome.runtime.id ||
    sender.frameId !== 0 ||
    sender.origin !== 'https://github.com' ||
    sender.documentLifecycle !== 'active' ||
    id == null
  )
    return false
  const isBatch = request?.action === 'batch-start' || request?.action === 'batch-status'
  chrome.tabs
    .get(id)
    .then<View | BatchReply | ModelsReply | undefined>(async (tab) => {
      const url = tab.url ?? ''
      if (request?.action === 'models') {
        const config = await getConfig()
        if (!config || !(await hasApiAccess(config))) return { models: [] }
        return { models: await listModels(config) }
      }
      if (isBatch) {
        const repo = prListRepo(url)
        if (
          !repo ||
          !Array.isArray(request.prs) ||
          request.prs.length === 0 ||
          request.prs.length > batchLimit ||
          !request.prs.every(
            (url: unknown) =>
              typeof url === 'string' && prUrl(url) === url && url.toLowerCase().startsWith(`${repo}/pull/`),
          )
        )
          return
        const unique = new Map<string, string>(request.prs.map((pr: string) => [pr.toLowerCase(), pr]))
        return batch([...unique.values()], request.action === 'batch-start', reviewChoice(request.choice))
      }
      if (!['status', 'review', 'again', 'settings', 'open'].includes(request?.action)) return
      const pr = prUrl(url)
      const list = prListUrl(url)
      const target = pr && pr === request.pr ? pr : list && list === request.triage ? list : null
      if (!target) return
      const choice = reviewChoice(request.choice)
      return navigator.locks.request(target.toLowerCase(), () => handle(request.action, target, { ...tab, id }, choice))
    })
    .then(respond, (error) =>
      respond(
        isBatch
          ? { states: {}, message: 'Could not load batch review status.' }
          : request?.action === 'models'
            ? { models: [] }
            : { phase: 'retry', message: error.message || 'Hermes request failed.' },
      ),
    )
  return true
})
