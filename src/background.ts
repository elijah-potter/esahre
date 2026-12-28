import { type Progress, readRun, startRun } from './hermes.ts'
import {
  type Action,
  type BatchReply,
  batchLimit,
  hostPattern,
  type ListState,
  prListRepo,
  prUrl,
  type ReviewOptions,
  type SavedSettings,
  type SourceTab,
  type View,
} from './review.ts'
import { openSession } from './session.ts'

type SavedReview = Extract<Progress, { phase: 'complete' }> & { savedAt: number }
type Pending = { key: string; pr?: string; options?: ReviewOptions }

/** Save before and after POST. The tab and the worker can both disappear. */
type Checkpoint =
  | ({ phase: 'queued' } & Pending)
  | ({ phase: 'submitting' } & Pending)
  | { phase: 'running'; runId: string }
  | Extract<Progress, { phase: 'failed' }>
  | SavedReview

function reviewView({ text, savedAt }: SavedReview): View {
  return { phase: 'complete', text, savedAt }
}

const local = chrome.storage.local
const storageReady = local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
chrome.action.onClicked.addListener(() => void chrome.runtime.openOptionsPage())

async function getConfig(): Promise<SavedSettings | undefined> {
  await storageReady
  return (await local.get('config')).config as SavedSettings | undefined
}

const slotFor = (config: SavedSettings, pr: string) => `${config.scope}:${pr.toLowerCase()}`
const reviewOptions = ({ model, effort, speed = '', prompt = '' }: SavedSettings): ReviewOptions => ({
  model,
  effort,
  speed,
  prompt,
})
const pendingOptions = (config: SavedSettings, pending?: Pending): ReviewOptions =>
  pending ? { ...reviewOptions(config), prompt: '', ...pending.options } : reviewOptions(config)

/** Requests for the same PR share a lock. Only explicitly queued work can start from an alarm. */
async function handle(action: Action | 'dispatch', pr: string, tab?: SourceTab): Promise<View> {
  const config = await getConfig()
  if (action === 'settings' || !config) {
    if (tab && action !== 'status') await chrome.runtime.openOptionsPage()
    return { phase: 'idle' }
  }
  const id = pr.toLowerCase()
  const slot = slotFor(config, pr)
  const state = (await local.get(slot))[slot] as Checkpoint | undefined
  if (action === 'dispatch') action = state?.phase === 'queued' ? 'review' : 'status'
  const save = (next: Checkpoint) => local.set({ [slot]: next })
  if (action === 'open') {
    if (!tab || state?.phase !== 'complete') throw new Error('No saved session for this PR. Refresh the page.')
    await openSession(tab, config.web, state.session)
    return reviewView(state)
  }
  if (state?.phase === 'complete' && action !== 'again') return reviewView(state)
  if (action === 'status' && state?.phase !== 'running') {
    if (!state) return { phase: 'idle' }
    if (state.phase === 'queued') return { phase: 'running', message: 'Queued for review.' }
    if (state.phase === 'submitting') return { phase: 'retry', message: 'Request interrupted. Retry to reconnect.' }
    return state
  }
  if (!(await chrome.permissions.contains({ origins: [hostPattern(config.api)] }))) {
    throw new Error('Save Settings to allow access to the Hermes API.')
  }
  if (state?.phase === 'running') {
    if (action !== 'status') return { phase: 'running', message: 'Reviewing…' }
    const progress = await readRun(config, state.runId)
    if (progress.phase === 'running') return progress
    const result = progress.phase === 'complete' ? { ...progress, savedAt: Date.now() } : progress
    await save(result)
    if (tab) await chrome.alarms.clear(id)
    return result.phase === 'complete' ? reviewView(result) : result
  }
  const pending = state?.phase === 'submitting' || state?.phase === 'queued' ? state : undefined
  const key = pending?.key ?? crypto.randomUUID()
  const originalPr = pending?.pr ?? pr
  const options = pendingOptions(config, pending)
  await save({ phase: 'submitting', key, pr: originalPr, options })
  const runId = await startRun({ ...config, ...options }, originalPr, key)
  await save({ phase: 'running', runId })
  await chrome.alarms.create(id, { periodInMinutes: 0.5, persistAcrossSessions: true })
  return { phase: 'running', message: 'Reviewing…' }
}

// Work queued by an explicit batch click can start after the list tab closes.
chrome.alarms.onAlarm.addListener(({ name: pr }) => {
  if (prUrl(pr) !== pr) return
  return navigator.locks
    .request(pr, async () => {
      const view = await handle('dispatch', pr)
      if (view.phase !== 'running') await chrome.alarms.clear(pr)
    })
    .catch(() => {
      /* Keep the checkpoint and try again on the next tick. */
    })
})

async function batch(prs: string[], enqueue: boolean): Promise<BatchReply> {
  const config = await getConfig()
  if (!config) {
    if (enqueue) await chrome.runtime.openOptionsPage()
    return { states: {}, ...(enqueue && { message: 'Save Hermes settings before starting a batch.' }) }
  }
  let queued = 0
  let failed = 0
  if (enqueue) {
    if (!(await chrome.permissions.contains({ origins: [hostPattern(config.api)] }))) {
      return { states: {}, message: 'Save Settings to allow access to the Hermes API.' }
    }
    await Promise.all(
      prs.map((pr, i) =>
        navigator.locks
          .request(pr.toLowerCase(), async () => {
            const slot = slotFor(config, pr)
            const state = (await local.get(slot))[slot] as Checkpoint | undefined
            if (state?.phase === 'queued' || state?.phase === 'running' || state?.phase === 'complete') return
            await chrome.alarms.create(pr.toLowerCase(), {
              delayInMinutes: (1 + 2 * i) / 60,
              periodInMinutes: 0.5,
              persistAcrossSessions: true,
            })
            const pending = state?.phase === 'submitting' ? state : undefined
            await local.set({
              [slot]: {
                phase: 'queued',
                pr: pending?.pr ?? pr,
                key: pending?.key ?? crypto.randomUUID(),
                options: pendingOptions(config, pending),
              },
            })
            queued++
          })
          .catch(() => {
            failed++
          }),
      ),
    )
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
    .then<View | BatchReply | undefined>((tab) => {
      const url = tab.url ?? ''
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
        return batch([...unique.values()], request.action === 'batch-start')
      }
      const pr = prUrl(url)
      if (!pr || pr !== request?.pr || !['status', 'review', 'again', 'settings', 'open'].includes(request.action))
        return
      return navigator.locks.request(pr.toLowerCase(), () => handle(request.action, pr, { ...tab, id }))
    })
    .then(respond, (error) =>
      respond(
        isBatch
          ? { states: {}, message: 'Could not load batch review status.' }
          : { phase: 'retry', message: error.message || 'Hermes request failed.' },
      ),
    )
  return true
})
