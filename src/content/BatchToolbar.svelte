<script lang="ts">
  import { batchLimit, type ReviewChoice } from '../review.ts'
  import ReviewButton from './ReviewButton.svelte'

  let {
    controls,
    onreview,
    ontriage,
  }: {
    controls: { count: number; hasRows: boolean; busy: boolean; message: string }
    onreview: (choice: ReviewChoice) => void
    ontriage: (choice: ReviewChoice) => void
  } = $props()

  const count = $derived(controls.count)
  const disabled = $derived(controls.busy || !count || count > batchLimit)
  const note = $derived.by(() => {
    if (controls.busy) return 'Submitting reviews…'
    if (controls.message) return controls.message
    if (count > batchLimit) return `Select up to ${batchLimit} PRs.`
    if (count) return `${count} selected`
    return controls.hasRows ? 'Select pull requests to review with Hermes.' : ''
  })
</script>

<div>
  <ReviewButton label="Review selected" busy={controls.busy} {disabled} onsubmit={onreview} />
  <ReviewButton label="Triage all" busy={controls.busy} onsubmit={ontriage} />
  <span role="status">{note}</span>
</div>
