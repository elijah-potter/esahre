import { batchLimit, type ReviewChoice, reviewChoice } from './review.ts'

export type Preset = 'review' | 'diagnosis' | 'triage'
export type ListState = 'idle' | 'queued' | 'submitting' | 'running' | 'complete' | 'failed'
export type SessionView = { id: string; canOpen?: false } & (
  | { phase: 'complete'; text: string }
  | { phase: 'queued' | 'submitting' | 'running' | 'failed' | 'unavailable'; message: string }
)

type Protocol = {
  startSession: {
    request: { seedUrl: string; preset: Preset; choice?: ReviewChoice }
    reply: { sessionId: string }
  }
  listSessions: { request: { seedUrl: string }; reply: { sessions: SessionView[]; legacyActive?: boolean } }
  openSession: { request: { sessionId: string }; reply: Record<never, never> }
  startBatch: {
    request: { seedUrls: string[]; choice?: ReviewChoice }
    reply: { queued: number; failed: number }
  }
  getBatchStatus: { request: { seedUrls: string[] }; reply: { states: Record<string, ListState> } }
  listModels: { request: Record<never, never>; reply: { models: string[] } }
  openSettings: { request: Record<never, never>; reply: Record<never, never> }
}

export type Kind = keyof Protocol
export type RequestOf<K extends Kind> = { kind: K } & Protocol[K]['request']
export type Request = { [K in Kind]: RequestOf<K> }[Kind]
export type ReplyOf<K extends Kind> = { kind: K } & Protocol[K]['reply']
export type Reply = { [K in Kind]: ReplyOf<K> }[Kind] | { kind: 'error'; message: string }

export const reply = <K extends Kind>(kind: K, fields: Protocol[K]['reply']): ReplyOf<K> => ({ kind, ...fields })

export const isBusy = (phase: SessionView['phase'] | ListState) =>
  phase === 'queued' || phase === 'submitting' || phase === 'running'

export function parseRequest(message: unknown): Request | undefined {
  if (!message || typeof message !== 'object' || !('kind' in message)) return
  const fields = message as Record<string, unknown>
  const { kind, seedUrl, seedUrls, sessionId, preset } = fields
  switch (kind) {
    case 'startSession':
      if (typeof seedUrl === 'string' && (preset === 'review' || preset === 'diagnosis' || preset === 'triage')) {
        return { kind, seedUrl, preset, choice: reviewChoice(fields.choice) }
      }
      return
    case 'listSessions':
      if (typeof seedUrl === 'string') return { kind, seedUrl }
      return
    case 'openSession':
      if (typeof sessionId === 'string') return { kind, sessionId }
      return
    case 'startBatch':
    case 'getBatchStatus':
      if (
        Array.isArray(seedUrls) &&
        seedUrls.length > 0 &&
        seedUrls.length <= batchLimit &&
        seedUrls.every((url) => typeof url === 'string')
      ) {
        return kind === 'startBatch' ? { kind, seedUrls, choice: reviewChoice(fields.choice) } : { kind, seedUrls }
      }
      return
    case 'listModels':
    case 'openSettings':
      return { kind }
  }
}
