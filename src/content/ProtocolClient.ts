import type { BatchResult, Kind, Preset, PromptSettings, ReplyOf, RequestOf } from '../protocol.ts'
import { actionsDiagnosisPrompt, defaultReviewPrompt, defaultTriagePrompt, type ReviewChoice } from '../review.ts'

const defaultPrompts = { review: defaultReviewPrompt, diagnosis: actionsDiagnosisPrompt, triage: defaultTriagePrompt }

function sessionInput(prompts: PromptSettings, preset: Preset, seedUrl: string) {
  const custom = prompts[preset]
  const prompt = custom?.trim() ? custom : defaultPrompts[preset]
  return { seedUrl, input: `${prompt}\n\n${seedUrl}` }
}

async function send<K extends Kind>(request: RequestOf<K>): Promise<ReplyOf<K>> {
  const response = await chrome.runtime.sendMessage(request)
  if (response?.kind === 'error' && typeof response.message === 'string') throw new Error(response.message)
  if (response?.kind !== request.kind) throw new Error('Refresh the page to reconnect the extension.')
  return response
}

const getPromptSettings = async () => (await send({ kind: 'getPromptSettings' })).prompts

export async function startSession(seedUrl: string, preset: Preset, choice?: ReviewChoice) {
  const prompts = await getPromptSettings()
  return send({ kind: 'startSession', ...sessionInput(prompts, preset, seedUrl), choice })
}

export const listSessions = (seedUrl: string) => send({ kind: 'listSessions', seedUrl })

export const openSession = (sessionId: string) => send({ kind: 'openSession', sessionId })

export async function startBatch(seedUrls: string[], choice?: ReviewChoice) {
  const prompts = await getPromptSettings()
  const items = seedUrls.map((url) => sessionInput(prompts, 'review', url))
  return send({ kind: 'startBatch', items, choice })
}

export function batchSummary({ accepted, failed, unconfirmed, skipped }: BatchResult): string {
  return [
    `Accepted by Hermes: ${accepted}.`,
    failed && `Not accepted: ${failed}.`,
    unconfirmed && `Unconfirmed: ${unconfirmed}. Check Hermes before submitting again.`,
    skipped && `Already active: ${skipped}.`,
  ]
    .filter(Boolean)
    .join(' ')
}

export const getBatchStatus = async (seedUrls: string[]) => (await send({ kind: 'getBatchStatus', seedUrls })).states

export const listModels = async () => (await send({ kind: 'listModels' })).models

export const openSettings = () => send({ kind: 'openSettings' })
