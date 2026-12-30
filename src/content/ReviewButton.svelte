<script lang="ts">
  import Sparkles from '@lucide/svelte/icons/sparkles'
  import type { ModelOption } from '../protocol.ts'
  import { efforts, type ReviewChoice, speeds } from '../review.ts'
  import { listModels } from './ProtocolClient.ts'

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
  let models = $state.raw<ModelOption[]>([])
  let selectedModel = $state.raw<ModelOption | null>(null)
  let modelError = $state('')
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
    modelError = ''
    try {
      models = await listModels()
    } catch (error) {
      modelError = error instanceof Error ? error.message : 'Could not load Hermes models.'
    } finally {
      loading = false
    }
  }

  function toggle() {
    open = !open
    if (open) void fetchModels()
  }

  function submit() {
    const model = selectedModel
    onsubmit({ ...choice, ...(model && { model: model.id, provider: model.provider }) })
    selectedModel = null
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
        <select bind:value={selectedModel}>
          <option value={null}>Default</option>
          {#each models as model}
            <option value={model}>{model.label}</option>
          {/each}
        </select>
      </label>
      {#if !models.length}
        <span role="status"
          >{loading ? 'Loading models…' : modelError || 'No models available. Using the saved default.'}</span
        >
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
