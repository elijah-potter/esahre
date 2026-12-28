import { reviewRequest, type Settings } from './review.ts'

/** Only the final answer, not tool calls or reasoning, may leave the worker. */
export type Progress =
  | { phase: 'running'; message: string }
  | { phase: 'complete'; session: string; text: string }
  | { phase: 'failed'; message: string }

async function request(config: Settings, path: string, init: RequestInit) {
  const res = await fetch(`${config.api}/v1/runs${path}`, {
    ...init,
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    headers: { Authorization: `Bearer ${config.key}`, ...init.headers },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => {
    throw new Error('Cannot reach Hermes. Check the API address and connection.')
  })
  if (res.status === 401) throw new Error('Check the API server key in Settings. Do not use a model provider key.')
  if (res.status === 403)
    throw new Error('Add the exact origin from Settings to API_SERVER_CORS_ORIGINS and restart the Hermes API server.')
  if (res.status === 404 && path) return { status: 'expired' } as Record<string, unknown>
  if (res.status === 400)
    throw new Error('Hermes rejected the request. Check the model, thinking effort and speed in Settings.')
  if (!res.ok) throw new Error(`Hermes returned HTTP ${res.status}. Check the API address or try again.`)
  const data: unknown = await res.json().catch(() => null)
  if (!data || typeof data !== 'object') throw new Error('Invalid response. Check the Hermes API address.')
  return data as Record<string, unknown>
}

/** A retry after a lost response must use the same admission key. */
export async function startRun(config: Settings, pr: string, key: string): Promise<string> {
  const result = await request(config, '', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify(reviewRequest(pr, config)),
  })
  if (typeof result.run_id !== 'string' || !result.run_id) throw new Error('Missing Hermes run ID.')
  return result.run_id
}

export async function readRun(config: Settings, id: string): Promise<Progress> {
  const run = await request(config, `/${encodeURIComponent(id)}`, { method: 'GET' })
  if (run.run_id && run.run_id !== id) throw new Error('Hermes returned a different run ID.')
  switch (run.status) {
    case 'completed':
      if (
        typeof run.session_id !== 'string' ||
        !run.session_id ||
        typeof run.output !== 'string' ||
        !run.output.trim()
      ) {
        return { phase: 'failed', message: 'Hermes returned no review or session ID. Check the server version.' }
      }
      return { phase: 'complete', session: run.session_id, text: run.output }
    case 'unknown':
      return { phase: 'running', message: 'Check this run in Hermes. Its status is uncertain.' }
    case 'waiting_for_approval':
      return { phase: 'running', message: 'Waiting for approval. Approve or reject the request in Hermes.' }
    case 'queued':
    case 'started':
    case 'running':
    case 'stopping':
      return { phase: 'running', message: run.status === 'queued' ? 'Queued…' : 'Reviewing…' }
    case 'expired':
    case 'cancelled':
    case 'failed':
      return { phase: 'failed', message: `Review ${run.status}. Check Hermes before starting a new review.` }
    default:
      return { phase: 'failed', message: 'Unknown review status. Check Hermes before starting a new review.' }
  }
}
