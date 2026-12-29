<script lang="ts">
  import { onMount } from 'svelte'
  import { renderAnswer } from './markdown.ts'
  import ReviewButton from './ReviewButton.svelte'
  import { type Action, prListUrl, prUrl, type ReviewChoice, type View } from './review.ts'

  let {
    host,
    target,
    triage,
    initial,
  }: {
    host: HTMLElement
    target: string
    triage: boolean
    initial?: View
  } = $props()

  const current = (): View => initial ?? { phase: 'idle' }
  const review = createRun(current())
  const diagnosis = createRun({ phase: 'idle' }, true)
  const labels = $derived({
    idle: triage ? 'Triage all' : 'Review with Hermes',
    running: triage ? 'Triaging…' : 'Reviewing…',
    retry: 'Retry',
    failed: triage ? 'Start new triage' : 'Start new review',
    complete: triage ? 'Triage again' : 'Review again',
  })
  function isCurrent() {
    return host.isConnected && target === (triage ? prListUrl : prUrl)(location.href)
  }

  function createRun(initialView: View, diagnose = false) {
    let view = $state.raw(initialView)
    let busy = $state(false)
    const running = $derived(view.phase === 'running')
    const failed = $derived(view.phase === 'failed' || view.phase === 'retry')
    let note = $derived(statusText(view))

    function statusText(status: View) {
      if (status.phase === 'complete' && status.savedAt) {
        const saved = new Date(status.savedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
        return triage || diagnose ? `Saved ${saved}.` : `Saved ${saved}. Review again after new commits.`
      }
      if (!('message' in status)) return ''
      return status.message === 'Reviewing…' ? (diagnose ? 'Diagnosing actions…' : '') : status.message
    }

    async function send(action: Action, choice?: ReviewChoice) {
      if (busy || !isCurrent()) return
      busy = true
      if (action === 'review') {
        if (view.phase === 'complete') action = 'again'
        view = { phase: 'running', message: 'Reviewing…' }
      }
      try {
        const context = triage ? { triage: target } : { pr: target }
        const reply = (await chrome.runtime.sendMessage({
          action,
          ...context,
          ...(diagnose && { kind: 'diagnosis' }),
          ...((choice?.model || choice?.effort || choice?.speed) && { choice }),
        })) as View | undefined
        if (!isCurrent()) return
        if (!reply) throw new Error('Missing run status')
        if (action === 'open' || action === 'settings') note = statusText(reply)
        else view = reply
      } catch {
        if (isCurrent()) view = { phase: 'retry', message: 'Refresh the page to reconnect the extension.' }
      } finally {
        busy = false
      }
    }

    function start(choice?: ReviewChoice) {
      if (!running) void send('review', choice)
    }

    $effect(() => {
      if (!running || busy) return
      const timer = window.setTimeout(() => void send('status'), 2500)
      return () => clearTimeout(timer)
    })

    return {
      get view() {
        return view
      },
      get running() {
        return running
      },
      get failed() {
        return failed
      },
      get note() {
        return note
      },
      send,
      start,
    }
  }

  export function start(choice: ReviewChoice) {
    review.start(choice)
  }

  onMount(() => {
    if (!initial) void review.send('status')
    if (!triage) void diagnosis.send('status')
  })
</script>

<h2 class="panel-title">{host.ariaLabel}</h2>
<div>
  <ReviewButton label={labels[review.view.phase]} busy={review.running} onsubmit={start} />
  {#if !triage}
    <button
      type="button"
      class="diagnose"
      disabled={diagnosis.running}
      aria-busy={diagnosis.running}
      onclick={(event) => event.isTrusted && diagnosis.start()}
    >
      Diagnose Actions
    </button>
  {/if}
  <button
    type="button"
    class="open"
    hidden={review.view.phase !== 'complete'}
    onclick={(event) => event.isTrusted && review.send('open')}
  >
    Open session
  </button>
  {#if diagnosis.view.phase === 'complete'}
    <button type="button" class="open" onclick={(event) => event.isTrusted && diagnosis.send('open')}>
      Open diagnosis session
    </button>
  {/if}
  <button
    type="button"
    class="settings"
    hidden={!review.failed && !diagnosis.failed}
    onclick={(event) => event.isTrusted && review.send('settings')}
  >
    Settings
  </button>
  <span role="status" class={review.failed ? 'error' : ''}>{review.note}</span>
  {#if !triage}
    <span role="status" aria-label="Actions diagnosis" class={diagnosis.failed ? 'error' : ''}>{diagnosis.note}</span>
  {/if}
</div>
{#if review.view.phase === 'complete'}
  <article aria-label={host.ariaLabel} {@attach renderAnswer(review.view.text)}></article>
{/if}
{#if diagnosis.view.phase === 'complete'}
  <article aria-label="Actions diagnosis" {@attach renderAnswer(diagnosis.view.text)}></article>
{/if}
