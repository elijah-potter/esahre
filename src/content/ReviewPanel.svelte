<script lang="ts">
  import { onMount } from 'svelte'
  import { isBusy, type Preset, type SessionView } from '../protocol.ts'
  import type { ReviewChoice } from '../review.ts'
  import { answerPullRequests, renderAnswer } from './markdown.ts'
  import {
    listSessions,
    openAndReviewTriagePullRequests,
    openSession,
    openSettings,
    openTriagePullRequests,
    startSession,
  } from './ProtocolClient.ts'
  import ReviewButton from './ReviewButton.svelte'

  let {
    host,
    target,
    triage,
    initial,
  }: {
    host: HTMLElement
    target: string
    triage: boolean
    initial?: SessionView[]
  } = $props()

  const initialSessions = () => initial ?? []
  let sessions = $state.raw(initialSessions())
  let note = $state('')
  let starting = $state(false)
  let reviewing = $state(false)
  let reviewStatus = $state('')
  let reading = $state(false)
  let legacyActive = $state(false)
  let revision = 0

  const [latestTriage, ...previousTriages] = $derived(
    triage ? sessions.toSorted((left, right) => (right.startedAt ?? 0) - (left.startedAt ?? 0)) : [],
  )
  const startDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  const triageStatus = {
    submitting: 'Submitting',
    running: 'In progress',
    complete: 'Complete',
    failed: 'Failed',
    unconfirmed: 'Submission unconfirmed',
    notSubmitted: 'Not submitted',
    unavailable: 'Unavailable',
  }
  const message = (error: unknown) => (error instanceof Error ? error.message : 'Hermes request failed.')

  async function refresh() {
    const started = revision
    reading = true
    try {
      const next = await listSessions(target)
      if (revision === started) {
        sessions = next.sessions
        legacyActive = next.legacyActive ?? false
        note = ''
      }
    } catch (error) {
      if (revision === started) note = message(error)
    } finally {
      if (revision === started) reading = false
    }
  }

  async function launch(preset: Preset, choice?: ReviewChoice) {
    if (starting) return
    starting = true
    note = ''
    revision++
    reading = false
    try {
      const { sessionId } = await startSession(target, preset, choice)
      if (!sessions.some(({ id }) => id === sessionId)) {
        sessions = [{ id: sessionId, phase: 'submitting', message: 'Checking session status…' }, ...sessions]
      }
      await refresh()
    } catch (error) {
      note = message(error)
    } finally {
      starting = false
    }
  }

  async function open(id: string) {
    try {
      await openSession(id)
    } catch (error) {
      note = message(error)
    }
  }

  async function openPullRequests(urls: string[]) {
    try {
      await openTriagePullRequests(urls)
    } catch (error) {
      note = message(error)
    }
  }

  async function openAndReview(urls: string[]) {
    if (reviewing) return
    reviewing = true
    reviewStatus = ''
    try {
      reviewStatus = await openAndReviewTriagePullRequests(target, urls)
    } catch (error) {
      reviewStatus = message(error)
    } finally {
      reviewing = false
    }
  }

  export function start(choice: ReviewChoice) {
    void launch(triage ? 'triage' : 'review', choice)
  }

  onMount(() => {
    if (!initial && !starting) void refresh()
  })

  $effect(() => {
    if (starting || reading || (!legacyActive && !sessions.some(({ phase }) => isBusy(phase)))) return
    const timer = window.setTimeout(() => void refresh(), 2500)
    return () => clearTimeout(timer)
  })
</script>

<h2 class="panel-title">{host.ariaLabel}</h2>
<div>
  <ReviewButton label={triage ? 'Triage all' : 'Review with Hermes'} busy={starting} onsubmit={start} />
  {#if !triage}
    <button
      type="button"
      class="diagnose"
      disabled={starting}
      onclick={(event) => event.isTrusted && launch('diagnosis')}
    >
      Diagnose Actions
    </button>
  {/if}
  {#if note || sessions.some(({ phase }) => phase === 'failed' || phase === 'unavailable' || phase === 'unconfirmed')}
    <button
      type="button"
      class="settings"
      onclick={(event) => event.isTrusted && openSettings().catch((error: unknown) => (note = message(error)))}
    >
      Settings
    </button>
  {/if}
  <span role="status" class="error">{note}</span>
  {#if reviewStatus}
    <span role="status">{reviewStatus}</span>
  {/if}
  {#if legacyActive}
    <span role="status">Waiting for an existing run to finish…</span>
  {/if}
</div>
{#snippet sessionBody(session: SessionView)}
  {#if session.phase === 'complete'}
    <article aria-label={host.ariaLabel} {@attach renderAnswer(session.text)}></article>
  {:else}
    <span role="status" class={isBusy(session.phase) ? '' : 'error'}>
      {session.message}
    </span>
  {/if}
{/snippet}

{#snippet openSessionButton(session: SessionView)}
  {#if session.canOpen !== false && session.phase !== 'submitting'}
    <button type="button" class="open" onclick={(event) => event.isTrusted && open(session.id)}>Open session</button>
  {/if}
{/snippet}

{#snippet triagePullRequests(session: SessionView)}
  {const urls = $derived(session.phase === 'complete' ? answerPullRequests(session.text) : [])}
  {#if urls.length}
    <button type="button" class="open-prs" onclick={(event) => event.isTrusted && openPullRequests(urls)}>
      Open PRs ({urls.length})
    </button>
    <button
      type="button"
      class="open-review-prs"
      disabled={reviewing}
      aria-busy={reviewing}
      onclick={(event) => event.isTrusted && openAndReview(urls)}
    >
      Open PRs &amp; Review
    </button>
  {/if}
{/snippet}

{#snippet startTime(startedAt?: number)}
  {#if startedAt !== undefined}
    <time datetime={new Date(startedAt).toISOString()}>{startDate.format(startedAt)}</time>
  {:else}
    <span>Start time unknown</span>
  {/if}
{/snippet}

{#if triage}
  {#if latestTriage}
    <section aria-label="Latest triage" class="latest-triage">
      <h3>Latest triage</h3>
      <p>{@render startTime(latestTriage.startedAt)}</p>
      {@render sessionBody(latestTriage)}
      <div class="triage-actions">
        {@render openSessionButton(latestTriage)}
        {@render triagePullRequests(latestTriage)}
      </div>
    </section>
  {/if}
  {#if previousTriages.length}
    <table class="triage-history">
      <caption>
        Previous triages
      </caption>
      <thead>
        <tr>
          <th scope="col">Started</th>
          <th scope="col">Status</th>
          <th scope="col">Actions</th>
        </tr>
      </thead>
      <tbody>
        {#each previousTriages as session (session.id)}
          <tr>
            <td>{@render startTime(session.startedAt)}</td>
            <td>{triageStatus[session.phase]}</td>
            <td>
              <div>
                {@render openSessionButton(session)}
                {@render triagePullRequests(session)}
              </div>
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}
{:else}
  {#each sessions as session (session.id)}
    <section aria-label="Hermes session">
      {@render sessionBody(session)}
      {@render openSessionButton(session)}
    </section>
  {/each}
{/if}
