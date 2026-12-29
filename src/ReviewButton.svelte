<script lang="ts">
  import Sparkles from '@lucide/svelte/icons/sparkles'
  import { efforts, type ModelsReply, type ReviewChoice, speeds } from './review.ts'

  const defaults = { model: '', effort: '', speed: '' }

  let {
    label,
    busy = false,
    disabled = false,
    onsubmit,
  }: {
    label: string
    busy?: boolean
    disabled?: boolean
    onsubmit: (choice: ReviewChoice) => void
  } = $props()

  const choice = $state<ReviewChoice>({ ...defaults })
  let open = $state(false)
  let models = $state<string[]>([])
  let loading = $state(false)
  let group = $state<HTMLDivElement>()
  let arrow = $state<HTMLButtonElement>()

  $effect(() => {
    const root = group?.getRootNode()
    if (!(root instanceof ShadowRoot)) return
    const closeInside = (event: Event) => {
      if (open && group && !event.composedPath().includes(group)) open = false
    }
    const closeOutside = (event: MouseEvent) => {
      if (open && !event.composedPath().includes(root.host)) open = false
    }
    root.addEventListener('click', closeInside, true)
    window.addEventListener('click', closeOutside, true)
    return () => {
      root.removeEventListener('click', closeInside, true)
      window.removeEventListener('click', closeOutside, true)
    }
  })

  async function fetchModels() {
    if (loading || models.length) return
    loading = true
    try {
      const reply = (await chrome.runtime.sendMessage({ action: 'models' })) as ModelsReply | undefined
      models = reply?.models ?? []
    } catch {
      models = []
    } finally {
      loading = false
    }
  }

  function toggle() {
    open = !open
    if (open) void fetchModels()
  }

  function submit() {
    onsubmit({ ...choice })
    Object.assign(choice, defaults)
    open = false
  }
</script>

<svelte:window
  onkeydown={(event) => {
    if (event.key === 'Escape' && open) {
      open = false
      arrow?.focus()
    }
  }}
/>

<div bind:this={group} class="split">
  <button
    type="button"
    class="review"
    disabled={busy || disabled}
    aria-busy={busy}
    onclick={(event) => event.isTrusted && !disabled && submit()}
  >
    <Sparkles aria-hidden="true" size={14} />
    {label}
  </button>
  <button
    type="button"
    class="picker-toggle"
    bind:this={arrow}
    aria-expanded={open}
    aria-label={`${label} options`}
    onclick={(event) => event.isTrusted && toggle()}
  >
    ▾
  </button>
  {#if open}
    <div class="picker">
      <h3 class="picker-title">Review options</h3>
      <label>
        Model
        <select bind:value={choice.model}>
          <option value="">Default</option>
          {#each models as model (model)}
            <option value={model}>{model}</option>
          {/each}
        </select>
      </label>
      {#if !models.length}
        <span role="status">{loading ? 'Loading models…' : 'No models available. Using the saved default.'}</span>
      {/if}
      <label>
        Effort
        <select bind:value={choice.effort}>
          {#each efforts as effort (effort || 'default')}
            <option value={effort}>{effort || 'Default'}</option>
          {/each}
        </select>
      </label>
      <label>
        Speed
        <select bind:value={choice.speed}>
          {#each Object.entries(speeds) as [value, text] (value || 'default')}
            <option {value}>{text}</option>
          {/each}
        </select>
      </label>
    </div>
  {/if}
</div>
