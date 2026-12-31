<script lang="ts">
  import GitPullRequest from '@lucide/svelte/icons/git-pull-request'
  import {
    actionsDiagnosisPrompt,
    defaultReviewPrompt,
    defaultTriagePrompt,
    efforts,
    hostPattern,
    previousPermissions,
    type SavedSettings,
    settings,
    speeds,
  } from '../review.ts'

  let previous: SavedSettings | undefined
  let fields = $state(formFields())
  let status = $state('')
  let failed = $state(false)
  let busy = $state(true)

  function showError(error: unknown) {
    failed = true
    status = error instanceof Error ? error.message : 'Chrome could not save these settings.'
  }

  function formFields(config?: SavedSettings) {
    return {
      api: config?.api ?? 'http://127.0.0.1:8642',
      web: config?.web ?? 'http://127.0.0.1:9120',
      key: config?.key ?? '',
      model: config?.model ?? '',
      effort: config?.effort ?? '',
      speed: config?.speed ?? '',
      prompt: config?.prompt ?? defaultReviewPrompt,
      triagePrompt: config?.triagePrompt ?? defaultTriagePrompt,
      diagnosisPrompt: config?.diagnosisPrompt ?? actionsDiagnosisPrompt,
    }
  }

  function populate(config: SavedSettings) {
    previous = config
    fields = formFields(config)
  }

  async function load() {
    await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
    const { config } = await chrome.storage.local.get('config')
    if (config) populate(config as SavedSettings)
    busy = false
  }

  function changeApi(event: Event & { currentTarget: HTMLInputElement }) {
    if (previous && event.currentTarget.value !== previous.api && fields.key === previous.key) fields.key = ''
  }

  async function save(event: SubmitEvent) {
    event.preventDefault()
    if (busy) return
    busy = true
    try {
      const next = settings(fields)
      const origins = [hostPattern(next.api)]
      if (!(await chrome.permissions.request({ origins }))) {
        throw new Error('Select Save settings and allow Chrome to access the Hermes API.')
      }
      const stale = previous ? previousPermissions(previous).filter((old) => !origins.includes(old)) : []
      const scope =
        previous && previous.api === next.api && previous.key === next.key ? previous.scope : crypto.randomUUID()
      const config = { ...next, scope }
      await chrome.storage.local.set({ config })
      populate(config)
      failed = false
      status = 'Settings saved. Refresh open GitHub tabs to load the extension.'
      if (stale.length) {
        await chrome.permissions.remove({ origins: stale }).catch(() => {
          status = 'Saved. Remove the old host permission in Chrome.'
        })
      }
    } catch (error) {
      showError(error)
    } finally {
      busy = false
    }
  }

  void load().catch(showError)
</script>

<main>
  <header>
    <GitPullRequest aria-hidden="true" class="extension-icon" size={44} />
    <div>
      <h1>
        <button type="button" class="brand" aria-label="ESAHRE: Elijah's Super Awesome Hermes Review Extension">
          {#each "Elijah's Super Awesome Hermes Review Extension".split(' ') as word}
            <span
              >{word[0]}<i><b>{word.slice(1)}</b></i></span
            >
          {/each}
        </button>
      </h1>
      <p>Review pull requests on GitHub without posting a comment.</p>
    </div>
  </header>
  <form autocomplete="off" onsubmit={save} oninput={() => (status = '')}>
    <section>
      <h2>Hermes connection</h2>
      <label for="api">API address</label>
      <input id="api" type="url" bind:value={fields.api} oninput={changeApi} required spellcheck="false">
      <p>Use a Hermes profile with read-only access to the repository. Use HTTPS or HTTP on localhost.</p>
      <label for="key">Hermes API server key</label>
      <input
        id="key"
        bind:value={fields.key}
        type="password"
        placeholder="Hermes API server key"
        autocomplete="off"
        spellcheck="false"
        required
      >
      <p>
        Use the server key, not a model provider key. Chrome stores the key and reviews in this profile. A different API
        address or key starts a separate review history.
      </p>
      <label for="web">Web UI address</label>
      <input id="web" type="url" bind:value={fields.web} required spellcheck="false">
      <p>
        Use the same Hermes profile for both addresses. For local Hermes, run <code>hermes webapp</code>
        and keep a signed-in tab in the same window as GitHub. Match its hostname and port exactly.
      </p>
      <details>
        <summary>Allow this extension on the API server</summary>
        <p>
          Add this exact origin to <code>API_SERVER_CORS_ORIGINS</code>. Keep existing entries. Do not use a wildcard.
          Restart the API server after changes.
        </p>
        <code id="origin">chrome-extension://{chrome.runtime.id}</code>
      </details>
    </section>
    <section>
      <h2>Review settings</h2>
      <div class="grid">
        <div>
          <label for="model">Model ID</label>
          <input id="model" bind:value={fields.model} type="text" placeholder="Hermes default" spellcheck="false">
        </div>
        <div>
          <label for="effort">Thinking effort</label>
          <select id="effort" bind:value={fields.effort}>
            {#each efforts as id}
              <option value={id}>{id || 'Hermes default'}</option>
            {/each}
          </select>
        </div>
      </div>
      <label for="speed">Model speed</label>
      <select id="speed" aria-describedby="speed-help" bind:value={fields.speed}>
        {#each Object.entries(speeds) as [id, label]}
          <option value={id}>{label}</option>
        {/each}
      </select>
      <p id="speed-help">
        Speed is separate from thinking effort. Faster tiers require provider support and can cost more.
      </p>
      <label for="prompt">Review prompt</label>
      <textarea id="prompt" bind:value={fields.prompt} rows="4" aria-describedby="prompt-help"></textarea>
      <p id="prompt-help">
        The extension sends these instructions and the PR link, not the diff. Clear this field to restore the default
        prompt.
      </p>
      <label for="diagnosisPrompt">Diagnosis prompt</label>
      <textarea
        id="diagnosisPrompt"
        bind:value={fields.diagnosisPrompt}
        rows="4"
        aria-describedby="diagnosis-prompt-help"
      ></textarea>
      <p id="diagnosis-prompt-help">
        The extension sends these instructions and the PR link when diagnosing GitHub Actions. Clear this field to
        restore the default diagnosis prompt.
      </p>
      <label for="triagePrompt">Triage prompt</label>
      <textarea
        id="triagePrompt"
        bind:value={fields.triagePrompt}
        rows="4"
        aria-describedby="triage-prompt-help"
      ></textarea>
      <p id="triage-prompt-help">
        The extension sends these instructions and the unfiltered repository PR list link. Clear this field to restore
        the default triage prompt.
      </p>
    </section>
    <footer>
      <span id="status" role="status" class={failed ? 'error' : ''}>{status}</span>
      <button type="submit" disabled={busy}>Save settings</button>
    </footer>
  </form>
</main>
