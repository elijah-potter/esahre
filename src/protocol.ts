import { batchLimit, type ReviewChoice, reviewChoice } from './review.ts'

export type Preset = 'review' | 'diagnosis' | 'triage'
export type PromptSettings = Partial<Record<Preset, string>>
export type SessionInput = { seedUrl: string; input: string }
export type ModelOption = { id: string; provider: string; label: string }
type FailedState = 'failed' | 'unconfirmed' | 'notSubmitted'
export type ListState = 'idle' | 'submitting' | 'running' | 'complete' | FailedState
export type BatchResult = { accepted: number; failed: number; unconfirmed: number; skipped: number }
export type SessionView = { id: string; canOpen?: false; startedAt?: number } & (
  | { phase: 'complete'; text: string }
  | { phase: 'submitting' | 'running' | 'unavailable' | FailedState; message: string }
)

type Protocol = {
  getPromptSettings: { request: Record<never, never>; reply: { prompts: PromptSettings } }
  startSession: {
    request: SessionInput & { choice?: ReviewChoice }
    reply: { sessionId: string }
  }
  listSessions: { request: { seedUrl: string }; reply: { sessions: SessionView[]; legacyActive?: boolean } }
  openSession: { request: { sessionId: string }; reply: Record<never, never> }
  openTriagePullRequests: { request: { urls: string[] }; reply: Record<never, never> }
  startBatch: {
    request: { items: SessionInput[]; choice?: ReviewChoice }
    reply: BatchResult
  }
  getBatchStatus: { request: { seedUrls: string[] }; reply: { states: Record<string, ListState> } }
  listModels: { request: Record<never, never>; reply: { models: ModelOption[] } }
  openSettings: { request: Record<never, never>; reply: Record<never, never> }
}

export type Kind = keyof Protocol
export type RequestOf<K extends Kind> = { kind: K } & Protocol[K]['request']
export type Request = { [K in Kind]: RequestOf<K> }[Kind]
export type ReplyOf<K extends Kind> = { kind: K } & Protocol[K]['reply']
export type Reply = { [K in Kind]: ReplyOf<K> }[Kind] | { kind: 'error'; message: string }

export const reply = <K extends Kind>(kind: K, fields: Protocol[K]['reply']): ReplyOf<K> => ({ kind, ...fields })

export const isBusy = (phase: SessionView['phase'] | ListState) => phase === 'submitting' || phase === 'running'

function parseSessionInput(value: unknown): SessionInput | undefined {
  if (!value || typeof value !== 'object') return
  const { seedUrl, input } = value as Record<string, unknown>
  if (typeof seedUrl === 'string' && typeof input === 'string' && input.trim()) return { seedUrl, input }
}

export function parseRequest(message: unknown): Request | undefined {
  if (!message || typeof message !== 'object' || !('kind' in message)) return
  const fields = message as Record<string, unknown>
  const { kind, seedUrl, seedUrls, sessionId, items, urls } = fields
  switch (kind) {
    case 'startSession': {
      const session = parseSessionInput(fields)
      if (session) return { kind, ...session, choice: reviewChoice(fields.choice) }
      return
    }
    case 'listSessions':
      if (typeof seedUrl === 'string') return { kind, seedUrl }
      return
    case 'openSession':
      if (typeof sessionId === 'string') return { kind, sessionId }
      return
    case 'openTriagePullRequests':
      if (Array.isArray(urls) && urls.length && urls.every((url) => typeof url === 'string')) return { kind, urls }
      return
    case 'startBatch': {
      if (!Array.isArray(items) || !items.length || items.length > batchLimit) return
      const sessions = items.map(parseSessionInput)
      if (sessions.every((session) => session !== undefined)) {
        return { kind, items: sessions, choice: reviewChoice(fields.choice) }
      }
      return
    }
    case 'getBatchStatus':
      if (
        Array.isArray(seedUrls) &&
        seedUrls.length > 0 &&
        seedUrls.length <= batchLimit &&
        seedUrls.every((url) => typeof url === 'string')
      ) {
        return { kind, seedUrls }
      }
      return
    case 'getPromptSettings':
    case 'listModels':
    case 'openSettings':
      return { kind }
  }
}
