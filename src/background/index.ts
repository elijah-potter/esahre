import {
  isBusy,
  type ListState,
  parseRequest,
  type Reply,
  type Request,
  type RequestOf,
  reply,
  type SessionInput,
  type SessionView,
} from '../protocol.ts'
import {
  hostPattern,
  prListRepo,
  prUrl,
  type ReviewChoice,
  type SavedSettings,
  type SourceTab,
  seedUrl,
  sessionUrl,
  splitOptions,
} from '../review.ts'
import { listModels, prepareArchivedSession, readRun, readSession, readSessionStart, startRun } from './hermes.ts'

type RequestTab = SourceTab & { url?: string }
type SessionRecord = { seedUrl: string | null; runId: string | null; startedAt?: number }
type Pending = { scope: string; url: string; startedAt?: number } & (
  | { queued: true; key: string; input: string; options: ReviewChoice }
  | { queued: false; failure?: string }
)
type Legacy =
  | { phase: 'complete'; session: string }
  | { phase: 'running'; runId: string }
  | { phase: 'failed' }
  | { phase: 'queued' | 'submitting'; key: string }

const local = chrome.storage.local
const ready = local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
const polling = { periodInMinutes: 0.5, persistAcrossSessions: true }
const sessionPrefix = 'session:'
const pendingPrefix = 'pending:'
const diagnosisPrefix = 'diagnosis:'
const alarmName = (id: string) => `${sessionPrefix}${id}`
const pendingKey = (id: string) => `${pendingPrefix}${id}`
const uncertainSubmission = 'Submission could not be confirmed. Check Hermes before starting a new run.'
const unstartedSubmission = 'This queued session did not start. Start a new session.'
const lockSession = <T>(id: string, fn: () => Promise<T>) => navigator.locks.request(alarmName(id), fn)
const lockPage = <T>(url: string, fn: () => Promise<T>) => navigator.locks.request(`page:${url}`, fn)
const missingSettings = 'Save Hermes settings before starting a session.'
const accessDenied = 'Save Settings to allow access to the Hermes API.'
const hasAccess = (config: SavedSettings) => chrome.permissions.contains({ origins: [hostPattern(config.api)] })
const errorText = (error: unknown) => (error instanceof Error ? error.message : 'Hermes request failed.')
const validId = (id: string) => Boolean(id) && id !== 'config' && !id.startsWith(pendingPrefix)

async function getConfig(): Promise<SavedSettings | undefined> {
  await ready
  return (await local.get('config')).config as SavedSettings | undefined
}

const saveSession = (id: string, record: SessionRecord) => local.set({ [id]: record })
const startTime = (startedAt?: number) => (startedAt === undefined ? {} : { startedAt })

function sessionRecord(value: unknown): SessionRecord | undefined {
  if (
    value &&
    typeof value === 'object' &&
    'seedUrl' in value &&
    (typeof value.seedUrl === 'string' || value.seedUrl === null) &&
    'runId' in value &&
    (typeof value.runId === 'string' || value.runId === null)
  ) {
    const startedAt = 'startedAt' in value && typeof value.startedAt === 'number' ? value.startedAt : undefined
    return { seedUrl: value.seedUrl, runId: value.runId, ...startTime(startedAt) }
  }
}

function pageSessions(data: Record<string, unknown>, target: string, scope: string) {
  const ids = Object.entries(data).flatMap(([key, value]) => {
    if (key.startsWith(pendingPrefix)) {
      const pending = value as Pending
      return pending.scope === scope && seedUrl(pending.url) === target ? [key.slice(pendingPrefix.length)] : []
    }
    return validId(key) && sessionRecord(value)?.seedUrl === target ? [key] : []
  })
  return [...new Set(ids.reverse())]
}

const savePending = (id: string, pending: Pending) => local.set({ [pendingKey(id)]: pending })

async function submit(config: SavedSettings, id: string, pending: Extract<Pending, { queued: true }>) {
  const { scope, url, options, key, input } = pending
  const started = { scope, url, queued: false } as const
  await savePending(id, started)
  const prepared =
    typeof input === 'string' ? await prepareArchivedSession(config, id).catch(errorText) : unstartedSubmission
  if (typeof prepared === 'string') {
    await savePending(id, { ...started, failure: prepared })
    await chrome.alarms.clear(alarmName(id))
    return
  }
  try {
    const runId = await startRun({ ...config, ...options }, input, key, id)
    await saveSession(id, { seedUrl: seedUrl(url), runId, ...startTime(prepared) })
  } catch (error) {
    const rejected = error instanceof Error && 'status' in error && (error.status === 400 || error.status === 409)
    if (rejected || prepared !== undefined) {
      await savePending(id, { ...started, ...startTime(prepared), ...(rejected && { failure: errorText(error) }) })
    }
    await chrome.alarms.clear(alarmName(id))
    return
  }
  await local.remove(pendingKey(id))
}

async function begin(config: SavedSettings, session: SessionInput, choice?: ReviewChoice, batchIndex?: number) {
  const key = crypto.randomUUID()
  const id = `review-${key}`
  const options = {
    model: choice?.model || config.model,
    provider: choice?.provider,
    effort: choice?.effort || config.effort,
    speed: choice?.speed || config.speed || '',
  }
  const pending = {
    scope: config.scope,
    key,
    url: session.seedUrl,
    input: session.input,
    options,
    queued: true,
  } as const
  await lockSession(id, async () => {
    const delayInMinutes = batchIndex === undefined ? polling.periodInMinutes : (1 + 2 * batchIndex) / 60
    await chrome.alarms.create(alarmName(id), { ...polling, delayInMinutes })
    if (batchIndex === undefined) {
      await submit(config, id, pending)
    } else {
      await savePending(id, pending)
    }
  })
  return id
}

async function readOutcome(config: SavedSettings, id: string, target: string | null): Promise<SessionView> {
  try {
    const triage = target !== null && prListRepo(target) !== null
    const text = await readSession(config, id, triage)
    return text
      ? { id, phase: 'complete', text }
      : { id, phase: 'unavailable', message: 'No result is available in Hermes.' }
  } catch (error) {
    return { id, phase: 'unavailable', message: errorText(error) }
  }
}

async function poll(config: SavedSettings, id: string, record: SessionRecord, runId: string): Promise<SessionView> {
  const progress = await readRun(config, runId)
  if (progress.phase === 'running') {
    return { id, ...progress }
  }
  if (progress.phase === 'failed') {
    if (progress.expired) {
      const outcome = await readOutcome(config, id, record.seedUrl)
      if (outcome.phase === 'complete') {
        await saveSession(id, { ...record, runId: null })
        return outcome
      }
    }
    return { id, phase: 'failed', message: progress.message }
  }
  const sessionId = validId(progress.session) ? progress.session : id
  const outcome = await readOutcome(config, sessionId, record.seedUrl)
  const retainedRun = outcome.phase === 'complete' && outcome.text.trim() === progress.text.trim() ? null : runId
  if (retainedRun === null || sessionId !== id) {
    const startedAt = sessionId === id ? record.startedAt : undefined
    await saveSession(sessionId, { seedUrl: record.seedUrl, runId: retainedRun, ...startTime(startedAt) })
  }
  if (sessionId !== id) {
    if (retainedRun) {
      await chrome.alarms.create(alarmName(sessionId), polling)
    }
    await local.remove([id, pendingKey(id)])
    await chrome.alarms.clear(alarmName(id))
  }
  return { id: sessionId, phase: 'complete', text: progress.text }
}

async function withSessionStart(config: SavedSettings, view: SessionView, startedAt?: number): Promise<SessionView> {
  if (startedAt !== undefined) {
    return { ...view, startedAt }
  }
  const record = sessionRecord((await local.get(view.id))[view.id])
  if (!record) {
    return view
  }
  const start = record.startedAt ?? (await readSessionStart(config, view.id).catch(() => undefined))
  if (start === undefined) {
    return view
  }
  if (record.startedAt === undefined) {
    await saveSession(view.id, { ...record, startedAt: start })
  }
  return { ...view, startedAt: start }
}

async function sessionView(config: SavedSettings, id: string): Promise<SessionView | undefined> {
  return lockSession(id, async () => {
    const key = pendingKey(id)
    const data = await local.get([id, key])
    const record = sessionRecord(data[id])
    if (record) {
      const view = record.runId
        ? await poll(config, id, record, record.runId).catch(
            (error: unknown): SessionView => ({
              id,
              phase: 'running',
              message: errorText(error),
            }),
          )
        : await readOutcome(config, id, record.seedUrl)
      return withSessionStart(config, view, view.id === id ? record.startedAt : undefined)
    }
    const pending = data[key] as Pending | undefined
    if (pending?.scope === config.scope) {
      if (pending.queued) {
        return { id, phase: 'queued', message: 'Queued…' }
      }
      return {
        id,
        phase: 'failed',
        message: pending.failure ?? uncertainSubmission,
        canOpen: false,
        ...startTime(pending.startedAt),
      }
    }
  })
}

async function migrateLegacy(config: SavedSettings, name: string): Promise<boolean> {
  const key = `${config.scope}:${name}`
  const state = (await local.get(key))[key] as Legacy | undefined
  if (!state) {
    return false
  }
  const diagnosis = name.startsWith(diagnosisPrefix)
  const url = diagnosis ? name.slice(diagnosisPrefix.length) : name
  const seed = seedUrl(url)
  if (state.phase === 'running') {
    try {
      const progress = await readRun(config, state.runId)
      if (progress.phase === 'running') {
        return true
      }
      if (progress.phase === 'complete' && validId(progress.session)) {
        const id = progress.session
        await lockSession(id, async () => {
          const outcome = await readOutcome(config, id, seed)
          const runId =
            outcome.phase === 'complete' && outcome.text.trim() === progress.text.trim() ? null : state.runId
          await saveSession(id, { seedUrl: seed, runId })
          if (runId) {
            await chrome.alarms.create(alarmName(id), polling)
          }
        })
      }
    } catch {
      return true
    }
  } else if (state.phase === 'complete' && validId(state.session)) {
    const id = state.session
    await lockSession(id, async () => {
      if (!sessionRecord((await local.get(id))[id])) {
        await saveSession(id, { seedUrl: seed, runId: null })
      }
    })
  } else if (state.phase === 'queued' || state.phase === 'submitting') {
    const failure = state.phase === 'queued' ? unstartedSubmission : undefined
    await savePending(`legacy-${state.key}`, { scope: config.scope, url, queued: false, failure })
  }
  await local.remove(key)
  await chrome.alarms.clear(name)
  return false
}

async function migratePage(config: SavedSettings, target: string) {
  const names = prUrl(target) ? [target, `${diagnosisPrefix}${target}`] : [target]
  const active = await Promise.all(names.map((name) => migrateLegacy(config, name)))
  return active.some(Boolean)
}

async function batchState(config: SavedSettings, url: string): Promise<ListState> {
  const target = url.toLowerCase()
  if (await migratePage(config, target)) {
    return 'running'
  }
  const data: Record<string, unknown> = await local.get(null)
  const states = await Promise.all(
    pageSessions(data, target, config.scope).map(async (id): Promise<ListState> => {
      const record = sessionRecord(data[id])
      const pending = data[pendingKey(id)] as Pending | undefined
      if (!record && pending) {
        return pending.queued ? 'queued' : 'failed'
      }
      if (!record?.runId) {
        return 'complete'
      }
      const view = await sessionView(config, id)
      return !view || view.phase === 'unavailable' ? 'idle' : view.phase
    }),
  )
  return states.find(isBusy) ?? states.find((state) => state !== 'idle') ?? 'idle'
}

chrome.action.onClicked.addListener(() => void chrome.runtime.openOptionsPage())
chrome.alarms.onAlarm.addListener(({ name }) => {
  const check = async () => {
    const config = await getConfig()
    if (!config || !(await hasAccess(config))) {
      return
    }
    if (name.startsWith(sessionPrefix)) {
      const id = name.slice(sessionPrefix.length)
      await lockSession(id, async () => {
        const key = pendingKey(id)
        const data = await local.get([id, key])
        const record = sessionRecord(data[id])
        const pending = data[key] as Pending | undefined
        if (pending?.scope === config.scope) {
          if (record) {
            await local.remove(key)
          } else if (pending.queued) {
            await submit(config, id, pending)
            return
          } else {
            await chrome.alarms.clear(name)
            return
          }
        }
        if (record?.runId) {
          const view = await poll(config, id, record, record.runId)
          if (isBusy(view.phase)) {
            return
          }
          if (view.phase === 'complete' && sessionRecord((await local.get(view.id))[view.id])?.runId) {
            return
          }
        }
        if (!pending || record) {
          await chrome.alarms.clear(name)
        }
      })
      return
    }
    const target = name.startsWith(diagnosisPrefix) ? name.slice(diagnosisPrefix.length) : name
    if (seedUrl(target) !== target) {
      return
    }
    await lockPage(target, async () => {
      if (!(await migrateLegacy(config, name))) {
        await chrome.alarms.clear(name)
      }
    })
  }
  return check().catch(() => undefined)
})

async function getApiContext() {
  const config = await getConfig()
  return { config, access: config !== undefined && (await hasAccess(config)) }
}

async function requireApiConfig() {
  const { config, access } = await getApiContext()
  if (!config) {
    await chrome.runtime.openOptionsPage()
    throw new Error(missingSettings)
  }
  if (!access) {
    throw new Error(accessDenied)
  }
  return config
}

function isBatchForRepo(url: string, seedUrls: string[]) {
  const repo = prListRepo(url)
  if (repo === null) {
    return false
  }
  const prefix = `${repo}/pull/`
  return seedUrls.every((value) => prUrl(value) === value && value.toLowerCase().startsWith(prefix))
}

async function handleOpenSettings() {
  await chrome.runtime.openOptionsPage()
  return reply('openSettings', {})
}

async function handleGetPromptSettings() {
  const { prompt: review, diagnosisPrompt: diagnosis, triagePrompt: triage } = (await getConfig()) ?? {}
  return reply('getPromptSettings', { prompts: { review, diagnosis, triage } })
}

async function handleListModels() {
  const { config, access } = await getApiContext()
  if (!config) {
    throw new Error('Save Hermes settings before loading models.')
  }
  if (!access) {
    throw new Error(accessDenied)
  }
  return reply('listModels', { models: await listModels(config) })
}

async function handleListSessions(request: RequestOf<'listSessions'>, url: string) {
  const target = seedUrl(url)
  if (!target || seedUrl(request.seedUrl) !== target) {
    return
  }
  const { config, access } = await getApiContext()
  if (!config) {
    return reply(request.kind, { sessions: [] })
  }
  const legacyActive = access && (await lockPage(target, () => migratePage(config, target)))
  const data: Record<string, unknown> = await local.get(null)
  const views = await Promise.all(
    pageSessions(data, target, config.scope).map((id) =>
      access
        ? sessionView(config, id)
        : {
            id,
            phase: 'unavailable' as const,
            message: accessDenied,
            ...startTime(
              sessionRecord(data[id])?.startedAt ?? (data[pendingKey(id)] as Pending | undefined)?.startedAt,
            ),
          },
    ),
  )
  return reply(request.kind, {
    sessions: views.filter((view) => view !== undefined),
    ...(legacyActive && { legacyActive }),
  })
}

async function handleStartSession(request: RequestOf<'startSession'>, url: string) {
  const target = seedUrl(url)
  if (!target || seedUrl(request.seedUrl) !== target) {
    return
  }
  const config = await requireApiConfig()
  const sessionId = await lockPage(target, () => begin(config, request, request.choice))
  return reply(request.kind, { sessionId })
}

async function handleOpenSession(request: RequestOf<'openSession'>, tab: RequestTab) {
  const target = seedUrl(tab.url ?? '')
  if (!target || !validId(request.sessionId)) {
    return
  }
  const config = await getConfig()
  if (!config) {
    return
  }
  const data = await local.get(request.sessionId)
  if (sessionRecord(data[request.sessionId])?.seedUrl !== target) {
    return
  }
  const options = prListRepo(target)
    ? { url: sessionUrl(config.web, request.sessionId), windowId: tab.windowId, active: true }
    : splitOptions(tab, config.web, request.sessionId)
  await chrome.tabs.create(options)
  return reply(request.kind, {})
}

async function handleStartBatch(request: RequestOf<'startBatch'>, url: string) {
  if (
    !isBatchForRepo(
      url,
      request.items.map((item) => item.seedUrl),
    )
  ) {
    return
  }
  const config = await requireApiConfig()
  const items = new Map(request.items.map((item) => [item.seedUrl.toLowerCase(), item]))
  const results = await Promise.allSettled(
    [...items.values()].map((item, index) =>
      lockPage(item.seedUrl.toLowerCase(), async () => {
        if (isBusy(await batchState(config, item.seedUrl))) {
          return false
        }
        await begin(config, item, request.choice, index)
        return true
      }),
    ),
  )
  return reply(request.kind, {
    queued: results.filter((result) => result.status === 'fulfilled' && result.value).length,
    failed: results.filter((result) => result.status === 'rejected').length,
  })
}

async function handleGetBatchStatus(request: RequestOf<'getBatchStatus'>, url: string) {
  if (!isBatchForRepo(url, request.seedUrls)) {
    return
  }
  const { config, access } = await getApiContext()
  const entries = await Promise.all(
    request.seedUrls.map(async (value) => {
      const state = config && access ? await lockPage(value.toLowerCase(), () => batchState(config, value)) : 'idle'
      return [value, state] as const
    }),
  )
  return reply(request.kind, { states: Object.fromEntries(entries) })
}

function handleRequest(request: Request, tab: RequestTab): Promise<Reply | undefined> {
  const url = tab.url ?? ''
  switch (request.kind) {
    case 'openSettings':
      return handleOpenSettings()
    case 'getPromptSettings':
      return handleGetPromptSettings()
    case 'listModels':
      return handleListModels()
    case 'listSessions':
      return handleListSessions(request, url)
    case 'startSession':
      return handleStartSession(request, url)
    case 'openSession':
      return handleOpenSession(request, tab)
    case 'startBatch':
      return handleStartBatch(request, url)
    case 'getBatchStatus':
      return handleGetBatchStatus(request, url)
  }
}

chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  const id = sender.tab?.id
  if (
    sender.id !== chrome.runtime.id ||
    sender.frameId !== 0 ||
    sender.origin !== 'https://github.com' ||
    sender.documentLifecycle !== 'active' ||
    id == null
  ) {
    return false
  }
  const request = parseRequest(message)
  if (!request) {
    return false
  }
  chrome.tabs
    .get(id)
    .then((tab) => handleRequest(request, { ...tab, id }))
    .then(respond, (error: unknown) => respond({ kind: 'error', message: errorText(error) }))
  return true
})
