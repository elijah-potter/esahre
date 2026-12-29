import {
  isBusy,
  type ListState,
  type Preset,
  parseRequest,
  type Reply,
  type Request,
  reply,
  type SessionView,
} from '../protocol.ts'
import {
  actionsDiagnosisPrompt,
  defaultPromptFor,
  hostPattern,
  prListRepo,
  prListUrl,
  prUrl,
  type ReviewChoice,
  type ReviewOptions,
  type SavedSettings,
  type SourceTab,
  seedUrl,
  splitOptions,
} from '../review.ts'
import { listModels, prepareArchivedSession, readRun, readSession, startRun } from './hermes.ts'

type SessionRecord = { seedUrl: string | null; runId: string | null }
type Pending = { scope: string; url: string } & (
  | { queued: true; key: string; options: ReviewOptions }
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

function sessionRecord(value: unknown): SessionRecord | undefined {
  if (
    value &&
    typeof value === 'object' &&
    'seedUrl' in value &&
    (typeof value.seedUrl === 'string' || value.seedUrl === null) &&
    'runId' in value &&
    (typeof value.runId === 'string' || value.runId === null)
  ) {
    return { seedUrl: value.seedUrl, runId: value.runId }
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

function optionsFor(config: SavedSettings, url: string, preset: Preset, choice?: ReviewChoice): ReviewOptions {
  const prompts = { diagnosis: actionsDiagnosisPrompt, triage: config.triagePrompt, review: config.prompt }
  const prompt = prompts[preset]
  return {
    model: choice?.model || config.model,
    effort: choice?.effort || config.effort,
    speed: choice?.speed || config.speed || '',
    prompt: prompt ?? defaultPromptFor(url),
  }
}

const savePending = (id: string, pending: Pending) => local.set({ [pendingKey(id)]: pending })

async function submit(config: SavedSettings, id: string, pending: Extract<Pending, { queued: true }>) {
  const { scope, url, options, key } = pending
  const started = { scope, url, queued: false } as const
  await savePending(id, started)
  const preparationError = await prepareArchivedSession(config, id).catch(errorText)
  if (preparationError !== undefined) {
    await savePending(id, { ...started, failure: preparationError })
    await chrome.alarms.clear(alarmName(id))
    return
  }
  try {
    const runId = await startRun({ ...config, ...options }, url, key, id)
    await saveSession(id, { seedUrl: seedUrl(url), runId })
  } catch (error) {
    if (error instanceof Error && 'status' in error && (error.status === 400 || error.status === 409)) {
      await savePending(id, { ...started, failure: errorText(error) })
    }
    await chrome.alarms.clear(alarmName(id))
    return
  }
  await local.remove(pendingKey(id))
}

async function begin(config: SavedSettings, url: string, preset: Preset, choice?: ReviewChoice, batchIndex?: number) {
  const key = crypto.randomUUID()
  const id = `review-${key}`
  const pending = {
    scope: config.scope,
    key,
    url,
    options: optionsFor(config, url, preset, choice),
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

async function readOutcome(config: SavedSettings, id: string): Promise<SessionView> {
  try {
    const text = await readSession(config, id)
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
      const outcome = await readOutcome(config, id)
      if (outcome.phase === 'complete') {
        await saveSession(id, { ...record, runId: null })
        return outcome
      }
    }
    return { id, phase: 'failed', message: progress.message }
  }
  const sessionId = validId(progress.session) ? progress.session : id
  const outcome = await readOutcome(config, sessionId)
  const retainedRun = outcome.phase === 'complete' && outcome.text.trim() === progress.text.trim() ? null : runId
  if (retainedRun === null || sessionId !== id) {
    await saveSession(sessionId, { ...record, runId: retainedRun })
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

async function sessionView(config: SavedSettings, id: string): Promise<SessionView | undefined> {
  return lockSession(id, async () => {
    const key = pendingKey(id)
    const data = await local.get([id, key])
    const record = sessionRecord(data[id])
    if (record?.runId) {
      try {
        return await poll(config, id, record, record.runId)
      } catch (error) {
        return { id, phase: 'running', message: errorText(error) }
      }
    }
    const pending = data[key] as Pending | undefined
    if (!record && pending?.scope === config.scope) {
      if (pending.queued) {
        return { id, phase: 'queued', message: 'Queued…' }
      }
      return { id, phase: 'failed', message: pending.failure ?? uncertainSubmission, canOpen: false }
    }
    if (record) {
      return readOutcome(config, id)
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
          const outcome = await readOutcome(config, id)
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
    const failure = state.phase === 'queued' ? 'This queued session did not start. Start a new session.' : undefined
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

async function handle(request: Request, tab: SourceTab & { url?: string }): Promise<Reply | undefined> {
  const url = tab.url ?? ''
  const target = seedUrl(url)
  if (request.kind === 'openSettings') {
    await chrome.runtime.openOptionsPage()
    return reply(request.kind, {})
  }
  const config = await getConfig()
  const access = config && (await hasAccess(config))
  switch (request.kind) {
    case 'listModels':
      return reply(request.kind, { models: config && access ? await listModels(config).catch(() => []) : [] })
    case 'listSessions': {
      if (!target || seedUrl(request.seedUrl) !== target) {
        return
      }
      if (!config) {
        return reply(request.kind, { sessions: [] })
      }
      const legacyActive = access && (await lockPage(target, () => migratePage(config, target)))
      const data: Record<string, unknown> = await local.get(null)
      const views = await Promise.all(
        pageSessions(data, target, config.scope).map((id) =>
          access ? sessionView(config, id) : { id, phase: 'unavailable' as const, message: accessDenied },
        ),
      )
      return reply(request.kind, {
        sessions: views.filter((view) => view !== undefined),
        ...(legacyActive && { legacyActive }),
      })
    }
    case 'startSession': {
      const source = request.preset === 'triage' ? prListUrl(url) : prUrl(url)
      if (!source || !target || seedUrl(request.seedUrl) !== target) {
        return
      }
      if (!config) {
        await chrome.runtime.openOptionsPage()
        throw new Error(missingSettings)
      }
      if (!access) {
        throw new Error(accessDenied)
      }
      const sessionId = await lockPage(target, () => begin(config, source, request.preset, request.choice))
      return reply(request.kind, { sessionId })
    }
    case 'openSession': {
      if (!config || !target || !validId(request.sessionId)) {
        return
      }
      const data = await local.get(request.sessionId)
      if (sessionRecord(data[request.sessionId])?.seedUrl !== target) {
        return
      }
      await chrome.tabs.create(splitOptions(tab, config.web, request.sessionId))
      return reply(request.kind, {})
    }
    case 'startBatch':
    case 'getBatchStatus': {
      const repo = prListRepo(url)
      if (
        !repo ||
        !request.seedUrls.every((value) => prUrl(value) === value && value.toLowerCase().startsWith(`${repo}/pull/`))
      ) {
        return
      }
      const urls = [...new Map(request.seedUrls.map((value) => [value.toLowerCase(), value])).values()]
      if (request.kind === 'getBatchStatus') {
        const entries = await Promise.all(
          request.seedUrls.map(
            async (value) =>
              [
                value,
                config && access
                  ? await lockPage(value.toLowerCase(), () => batchState(config, value))
                  : ('idle' as const),
              ] as const,
          ),
        )
        return reply(request.kind, { states: Object.fromEntries(entries) })
      }
      if (!config) {
        await chrome.runtime.openOptionsPage()
        throw new Error(missingSettings)
      }
      if (!access) {
        throw new Error(accessDenied)
      }
      const results = await Promise.allSettled(
        urls.map((value, index) =>
          lockPage(value.toLowerCase(), async () => {
            if (isBusy(await batchState(config, value))) {
              return false
            }
            await begin(config, value, 'review', request.choice, index)
            return true
          }),
        ),
      )
      return reply(request.kind, {
        queued: results.filter((result) => result.status === 'fulfilled' && result.value).length,
        failed: results.filter((result) => result.status === 'rejected').length,
      })
    }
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
    .then((tab) => handle(request, { ...tab, id }))
    .then(respond, (error: unknown) => respond({ kind: 'error', message: errorText(error) }))
  return true
})
