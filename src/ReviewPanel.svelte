<script lang="ts">
  import { onMount } from 'svelte'
  import { renderAnswer } from './markdown.ts'
  import { type Action, prListUrl, prUrl, type View } from './review.ts'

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

  let view = $state.raw<View>({ phase: 'idle' })
  let busy = $state(false)
  const labels = $derived({
    idle: triage ? 'Triage all' : 'Review with Hermes',
    running: triage ? 'Triaging…' : 'Reviewing…',
    retry: 'Retry',
    failed: triage ? 'Start new triage' : 'Start new review',
    complete: triage ? 'Triage again' : 'Review again',
  })
  const running = $derived(view.phase === 'running')
  const failed = $derived(view.phase === 'failed' || view.phase === 'retry')
  let note = $derived(statusText(view))

  function isCurrent() {
    return host.isConnected && target === (triage ? prListUrl : prUrl)(location.href)
  }

  function statusText(view: View) {
    if (view.phase === 'complete' && view.savedAt) {
      const saved = new Date(view.savedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
      return triage ? `Saved ${saved}.` : `Saved ${saved}. Review again after new commits.`
    }
    return 'message' in view && view.message !== 'Reviewing…' ? view.message : ''
  }

  async function send(action: Action) {
    if (busy || !isCurrent()) return
    busy = true
    if (action === 'review') {
      if (view.phase === 'complete') action = 'again'
      view = { phase: 'running', message: 'Reviewing…' }
    }
    try {
      const context = triage ? { triage: target } : { pr: target }
      const reply = (await chrome.runtime.sendMessage({ action, ...context })) as View | undefined
      if (!isCurrent()) return
      if (!reply) throw new Error('Missing review status')
      if (action === 'open' || action === 'settings') note = statusText(reply)
      else view = reply
    } catch {
      if (isCurrent()) view = { phase: 'retry', message: 'Refresh the page to reconnect the extension.' }
    } finally {
      busy = false
    }
  }

  onMount(() => {
    if (initial) view = initial
    else void send(triage ? 'review' : 'status')
  })

  $effect(() => {
    if (!running || busy) return
    const timer = window.setTimeout(() => void send('status'), 2500)
    return () => clearTimeout(timer)
  })
</script>

<h2 class="panel-title">{host.ariaLabel}</h2>
<div>
  <button
    type="button"
    class="review"
    disabled={running}
    aria-busy={running}
    onclick={(event) => event.isTrusted && !running && send('review')}
  >
    {labels[view.phase]}
  </button>
  <button
    type="button"
    class="open"
    hidden={view.phase !== 'complete'}
    onclick={(event) => event.isTrusted && send('open')}
  >
    Open session
  </button>
  <button type="button" class="settings" hidden={!failed} onclick={(event) => event.isTrusted && send('settings')}>
    Settings
  </button>
  <span role="status" class={failed ? 'error' : ''}>{note}</span>
</div>
{#if view.phase === 'complete'}
  <article aria-label={host.ariaLabel} {@attach renderAnswer(view.text)}></article>
{/if}
