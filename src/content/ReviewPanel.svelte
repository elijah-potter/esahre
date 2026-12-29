<script lang="ts">
  import { onMount } from 'svelte'
  import { isBusy, type Preset, type SessionView } from '../protocol.ts'
  import { type ReviewChoice, seedUrl } from '../review.ts'
  import { renderAnswer } from './markdown.ts'
  import { listSessions, openSession, openSettings, startSession } from './ProtocolClient.ts'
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
  let reading = $state(false)
  let legacyActive = $state(false)
  let revision = 0

  const isCurrent = () => host.isConnected && target === seedUrl(location.href)
  const message = (error: unknown) => (error instanceof Error ? error.message : 'Hermes request failed.')

  async function refresh() {
    const started = revision
    reading = true
    try {
      const next = await listSessions(target)
      if (isCurrent() && revision === started) {
        sessions = next.sessions
        legacyActive = next.legacyActive ?? false
        note = ''
      }
    } catch (error) {
      if (isCurrent() && revision === started) note = message(error)
    } finally {
      if (revision === started) reading = false
    }
  }

  async function launch(preset: Preset, choice?: ReviewChoice) {
    if (starting || !isCurrent()) return
    starting = true
    note = ''
    revision++
    reading = false
    try {
      const { sessionId } = await startSession(target, preset, choice)
      if (!isCurrent()) return
      if (!sessions.some(({ id }) => id === sessionId)) {
        sessions = [{ id: sessionId, phase: 'submitting', message: 'Checking session status…' }, ...sessions]
      }
      await refresh()
    } catch (error) {
      if (isCurrent()) note = message(error)
    } finally {
      starting = false
    }
  }

  async function open(id: string) {
    try {
      await openSession(id)
    } catch (error) {
      if (isCurrent()) note = message(error)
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
  {#if note || sessions.some(({ phase }) => phase === 'failed' || phase === 'unavailable')}
    <button
      type="button"
      class="settings"
      onclick={(event) => event.isTrusted && openSettings().catch((error: unknown) => (note = message(error)))}
    >
      Settings
    </button>
  {/if}
  <span role="status" class="error">{note}</span>
  {#if legacyActive}
    <span role="status">Waiting for an existing run to finish…</span>
  {/if}
</div>
{#each sessions as session (session.id)}
  <section aria-label="Hermes session">
    {#if session.phase === 'complete'}
      <article aria-label={host.ariaLabel} {@attach renderAnswer(session.text)}></article>
    {:else}
      <span role="status" class={session.phase === 'failed' || session.phase === 'unavailable' ? 'error' : ''}>
        {session.message}
      </span>
    {/if}
    {#if session.canOpen !== false && session.phase !== 'queued' && session.phase !== 'submitting'}
      <button type="button" class="open" onclick={(event) => event.isTrusted && open(session.id)}>Open session</button>
    {/if}
  </section>
{/each}
