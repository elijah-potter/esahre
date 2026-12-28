import { defaultReviewPrompt, efforts, permissionsFor, settings, type SavedSettings } from './review.ts'

const form = document.querySelector('form')!
const save = document.querySelector('button')!
const status = document.getElementById('status')!
const api = document.querySelector<HTMLInputElement>('#api')!
const web = document.querySelector<HTMLInputElement>('#web')!
const key = document.querySelector<HTMLInputElement>('#key')!
const model = document.querySelector<HTMLInputElement>('#model')!
const effort = document.querySelector<HTMLSelectElement>('#effort')!
const speed = document.querySelector<HTMLSelectElement>('#speed')!
const prompt = document.querySelector<HTMLTextAreaElement>('#prompt')!
let previous: SavedSettings | undefined

for (const id of efforts) effort.add(new Option(id || 'Hermes default', id))
prompt.value = defaultReviewPrompt
document.getElementById('origin')!.textContent = `chrome-extension://${chrome.runtime.id}`

function showError(error: unknown) {
  status.className = 'error'
  status.textContent = error instanceof Error ? error.message : 'Chrome could not save these settings.'
}

function populate(config: SavedSettings) {
  previous = config
  for (const field of [api, web, key, model, effort, speed]) field.value = config[field.id as keyof SavedSettings] ?? ''
  prompt.value = config.prompt ?? defaultReviewPrompt
}

async function load() {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
  const { config } = await chrome.storage.local.get('config')
  if (config) populate(config as SavedSettings)
  save.disabled = false
}

form.addEventListener('input', () => { status.textContent = '' })
api.addEventListener('input', () => {
  if (previous && api.value !== previous.api && key.value === previous.key) key.value = ''
})

form.addEventListener('submit', async event => {
  event.preventDefault()
  if (save.disabled) return
  save.disabled = true
  try {
    const next = settings({ api: api.value, web: web.value, model: model.value, effort: effort.value, speed: speed.value, key: key.value, prompt: prompt.value })
    const origins = permissionsFor(next)
    // Chrome requires the permission request to originate in the submit gesture.
    if (!await chrome.permissions.request({ origins })) {
      throw new Error('Chrome needs access to the selected Hermes addresses. Settings did not change.')
    }
    const stale = previous ? permissionsFor(previous).filter(old => !origins.includes(old)) : []
    const sameServer = previous && previous.api === next.api && previous.key === next.key
    const scope = sameServer ? previous!.scope : crypto.randomUUID()
    const config = { ...next, scope }
    await chrome.storage.local.set({ config })
    populate(config)
    status.className = ''
    status.textContent = 'Settings saved.'
    if (stale.length) {
      await chrome.permissions.remove({ origins: stale }).catch(() => {
        status.textContent = 'Saved. Remove the old host permission in Chrome.'
      })
    }
  } catch (error) { showError(error) }
  finally { save.disabled = false }
})

void load().catch(showError)
