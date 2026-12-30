import type { BatchResult, Kind, Preset, PromptSettings, ReplyOf, RequestOf } from '../protocol.ts'
import {
  actionsDiagnosisPrompt,
  batchLimit,
  defaultReviewPrompt,
  defaultTriagePrompt,
  prListRepo,
  type ReviewChoice,
} from '../review.ts'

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

export const openTriagePullRequests = (urls: string[]) => send({ kind: 'openTriagePullRequests', urls })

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

export async function openAndReviewTriagePullRequests(target: string, urls: string[]) {
  await openTriagePullRequests(urls)
  const repo = prListRepo(target)
  const eligible = repo ? urls.filter((url) => url.startsWith(`${repo}/pull/`)) : []
  if (!eligible.length) return 'No linked PRs are in this repository.'
  const total: BatchResult = { accepted: 0, failed: 0, unconfirmed: 0, skipped: 0 }
  for (let index = 0; index < eligible.length; index += batchLimit) {
    const result = await startBatch(eligible.slice(index, index + batchLimit))
    total.accepted += result.accepted
    total.failed += result.failed
    total.unconfirmed += result.unconfirmed
    total.skipped += result.skipped
  }
  return batchSummary(total)
}

export const getBatchStatus = async (seedUrls: string[]) => (await send({ kind: 'getBatchStatus', seedUrls })).states

export const listModels = async () => (await send({ kind: 'listModels' })).models

export const openSettings = () => send({ kind: 'openSettings' })
