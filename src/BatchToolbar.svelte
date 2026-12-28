<script lang="ts">
  import { batchLimit } from './review.ts'

  let {
    controls,
    onreview,
    ontriage,
  }: {
    controls: { count: number; hasRows: boolean; busy: boolean; expanded: boolean; message: string }
    onreview: () => void
    ontriage: () => void
  } = $props()

  const count = $derived(controls.count)
  const disabled = $derived(controls.busy || !count || count > batchLimit)
  const note = $derived.by(() => {
    if (controls.busy) return 'Queueing reviews…'
    if (controls.message) return controls.message
    if (count > batchLimit) return `Select up to ${batchLimit} PRs.`
    if (count) return `${count} selected`
    return controls.hasRows ? 'Select pull requests to review with Hermes.' : ''
  })
</script>

<div>
  <button type="button" {disabled} onclick={(event) => event.isTrusted && !disabled && onreview()}>
    Review selected
  </button>
  <button type="button" aria-expanded={controls.expanded} onclick={(event) => event.isTrusted && ontriage()}>
    Triage all
  </button>
  <span role="status">{note}</span>
</div>
