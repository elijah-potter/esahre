import type { Kind, Preset, ReplyOf, RequestOf } from '../protocol.ts'
import type { ReviewChoice } from '../review.ts'

async function send<K extends Kind>(request: RequestOf<K>): Promise<ReplyOf<K>> {
  const response = await chrome.runtime.sendMessage(request)
  if (response?.kind === 'error' && typeof response.message === 'string') throw new Error(response.message)
  if (response?.kind !== request.kind) throw new Error('Refresh the page to reconnect the extension.')
  return response
}

export const startSession = (seedUrl: string, preset: Preset, choice?: ReviewChoice) =>
  send({ kind: 'startSession', seedUrl, preset, choice })

export const listSessions = (seedUrl: string) => send({ kind: 'listSessions', seedUrl })

export const openSession = (sessionId: string) => send({ kind: 'openSession', sessionId })

export const startBatch = (seedUrls: string[], choice?: ReviewChoice) => send({ kind: 'startBatch', seedUrls, choice })

export const getBatchStatus = async (seedUrls: string[]) => (await send({ kind: 'getBatchStatus', seedUrls })).states

export const listModels = async () => (await send({ kind: 'listModels' })).models

export const openSettings = () => send({ kind: 'openSettings' })
