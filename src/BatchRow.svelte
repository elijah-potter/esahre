<script lang="ts">
  import { canQueue, type ListState } from './review.ts'

  let {
    pr,
    row,
    onselect,
  }: {
    pr: string
    row: { state: ListState; checked: boolean }
    onselect: (checked: boolean) => void
  } = $props()

  const labels: Record<ListState, string> = {
    idle: '',
    queued: 'Queued',
    submitting: 'Check status',
    running: 'Reviewing',
    complete: 'Review ready',
    failed: 'Review failed',
  }
</script>

<input
  type="checkbox"
  aria-label={`Review PR #${pr.split('/').at(-1)}`}
  checked={row.checked}
  disabled={!canQueue(row.state)}
  onchange={(event) => onselect(event.currentTarget.checked)}
>
<span hidden={!labels[row.state]}>{labels[row.state]}</span>
