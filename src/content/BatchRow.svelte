<script lang="ts">
  import { isBusy, type ListState } from '../protocol.ts'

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
    submitting: 'Submitting',
    running: 'Active in Hermes',
    complete: 'Session ready',
    failed: 'Session failed',
    unconfirmed: 'Submission unconfirmed',
    notSubmitted: 'Not submitted',
  }
</script>

<input
  type="checkbox"
  aria-label={`Review PR #${pr.split('/').at(-1)}`}
  checked={row.checked}
  disabled={isBusy(row.state)}
  onchange={(event) => onselect(event.currentTarget.checked)}
>
<span hidden={!labels[row.state]}>{labels[row.state]}</span>
