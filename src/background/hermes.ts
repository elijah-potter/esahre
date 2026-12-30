import type { ModelOption } from '../protocol.ts'
import { type ReviewChoice, runRequest, type Settings } from '../review.ts'

/** Only the final answer, not tool calls or reasoning, may leave the worker. */
export type Progress =
  | { phase: 'running'; message: string }
  | { phase: 'complete'; session: string; text: string }
  | { phase: 'failed'; message: string; expired?: true }

async function request(config: Settings, path: string, init: RequestInit, expected?: 'session-exists' | 'expired-run') {
  const res = await fetch(`${config.api}${path}`, {
    ...init,
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    headers: { Authorization: `Bearer ${config.key}`, ...init.headers },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => {
    throw new Error('Cannot reach Hermes. Check the API address and connection.')
  })
  const httpError = (message: string) => Object.assign(new Error(message), { status: res.status })
  if (res.status === 401) throw httpError('Check the API server key in Settings. Do not use a model provider key.')
  if (res.status === 403)
    throw httpError('Add the exact origin from Settings to API_SERVER_CORS_ORIGINS and restart the Hermes API server.')
  if (res.status === 404 && expected === 'expired-run') return { status: 'expired' } as Record<string, unknown>
  if (res.status === 400 && path === '/v1/runs')
    throw httpError('Hermes rejected the request. Check the model, thinking effort and speed in Settings.')
  if (res.status === 429 && path === '/v1/runs') throw httpError('Hermes rejected the request: too many requests.')
  const data: unknown = await res.json().catch(() => null)
  if (!res.ok) {
    if (res.status === 409 && expected === 'session-exists' && data && typeof data === 'object' && 'error' in data) {
      const { error } = data
      if (error && typeof error === 'object' && 'code' in error && error.code === 'session_exists') return {}
    }
    throw httpError(`Hermes returned HTTP ${res.status}. Check the API address or try again.`)
  }
  if (!data || typeof data !== 'object') throw new Error('Invalid response. Check the Hermes API address.')
  return data as Record<string, unknown>
}

function sessionStart(session: unknown): number | undefined {
  if (!session || typeof session !== 'object' || !('started_at' in session)) return
  const value = session.started_at
  if (typeof value === 'number' && value > 0 && value <= 8.64e12) return value * 1000
}

export async function readSessionStart(config: Settings, id: string): Promise<number | undefined> {
  const { session } = await request(config, `/api/sessions/${encodeURIComponent(id)}`, { method: 'GET' })
  return sessionStart(session)
}

/** Prepare a new review's session before any run can add messages to it. */
export async function prepareArchivedSession(config: Settings, id: string): Promise<number | undefined> {
  const headers = { 'Content-Type': 'application/json' }
  await request(config, '/api/sessions', { method: 'POST', headers, body: JSON.stringify({ id }) }, 'session-exists')
  const { session } = await request(config, `/api/sessions/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ archived: true }),
  })
  if (
    !session ||
    typeof session !== 'object' ||
    !('id' in session) ||
    session.id !== id ||
    !('archived' in session) ||
    session.archived !== true
  ) {
    throw new Error('Hermes did not confirm the session archive. Check the server version or retry.')
  }
  return sessionStart(session)
}

function providerModels(value: unknown): ModelOption[] {
  if (!value || typeof value !== 'object') return []
  const { slug, name, models, authenticated } = value as Record<string, unknown>
  if (authenticated === false || typeof slug !== 'string' || !slug.trim() || !Array.isArray(models)) return []
  const provider = slug.trim()
  const providerName = typeof name === 'string' && name.trim() ? name.trim() : provider
  return models.flatMap((value: unknown) => {
    const id = typeof value === 'string' ? value.trim() : ''
    return id ? [{ id, provider, label: `${id} — ${providerName}` }] : []
  })
}

export async function listModels(config: Settings): Promise<ModelOption[]> {
  const data = await request(config, '/api/model/options?include_unconfigured=false', { method: 'GET' }).catch(
    (error: unknown) => {
      if (error instanceof Error && 'status' in error && error.status === 404) {
        throw new Error(
          'This Hermes server does not support the model catalog. Update Hermes or set a Model ID in Settings.',
        )
      }
      throw error
    },
  )
  if (!Array.isArray(data.providers)) throw new Error('Hermes returned an invalid model catalog.')
  const options = data.providers.flatMap(providerModels)
  const unique = new Map(options.map((option) => [JSON.stringify([option.provider, option.id]), option]))
  return [...unique.values()].sort((left, right) => left.label.localeCompare(right.label))
}

export async function startRun(
  config: Settings & ReviewChoice,
  input: string,
  key: string,
  sessionId?: string,
): Promise<string> {
  const result = await request(config, '/v1/runs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ ...runRequest(input, config), ...(sessionId && { session_id: sessionId }) }),
  })
  if (typeof result.run_id !== 'string' || !result.run_id) throw new Error('Missing Hermes run ID.')
  return result.run_id
}

export async function readRun(config: Settings, id: string): Promise<Progress> {
  const run = await request(config, `/v1/runs/${encodeURIComponent(id)}`, { method: 'GET' }, 'expired-run')
  if (run.run_id && run.run_id !== id) throw new Error('Hermes returned a different run ID.')
  switch (run.status) {
    case 'completed':
      if (
        typeof run.session_id !== 'string' ||
        !run.session_id ||
        typeof run.output !== 'string' ||
        !run.output.trim()
      ) {
        return { phase: 'failed', message: 'Hermes returned no result or session ID. Check the server version.' }
      }
      return { phase: 'complete', session: run.session_id, text: run.output }
    case 'unknown':
      return { phase: 'running', message: 'Check this run in Hermes. Its status is uncertain.' }
    case 'waiting_for_approval':
      return { phase: 'running', message: 'Waiting for approval. Approve or reject the request in Hermes.' }
    case 'queued':
      return { phase: 'running', message: 'Accepted by Hermes; waiting to start.' }
    case 'started':
    case 'running':
    case 'stopping':
      return { phase: 'running', message: 'Hermes is working…' }
    case 'expired':
      return { phase: 'failed', message: 'Run status expired. Check the session in Hermes.', expired: true }
    case 'interrupted':
    case 'cancelled':
    case 'failed':
      return { phase: 'failed', message: `Run ${run.status}. Check Hermes before starting a new run.` }
    default:
      return { phase: 'failed', message: 'Unknown run status. Check this run in Hermes.' }
  }
}

export async function readSession(config: Settings, id: string, originalTurn = false): Promise<string | undefined> {
  const { data } = await request(config, `/api/sessions/${encodeURIComponent(id)}/messages`, { method: 'GET' })
  if (!Array.isArray(data)) throw new Error('Hermes returned no session messages. Check the server version.')
  const messages = data.filter((message) => message && typeof message === 'object' && !message.display_kind)
  const turnStart = originalTurn
    ? messages.findIndex(({ role }) => role === 'user')
    : messages.findLastIndex(({ role }) => role === 'user')
  const turnEnd = messages.findIndex(({ role }, index) => index > turnStart && role === 'user')
  const turn = messages.slice(turnStart + 1, turnEnd === -1 ? undefined : turnEnd)
  return turn.findLast(
    ({ role, content, tool_calls }) =>
      role === 'assistant' && typeof content === 'string' && content.trim() && !tool_calls?.length,
  )?.content
}
