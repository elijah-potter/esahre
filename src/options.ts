import {
  defaultReviewPrompt,
  defaultTriagePrompt,
  efforts,
  hostPattern,
  previousPermissions,
  type SavedSettings,
  settings,
  speeds,
} from './review.ts'

function required<K extends keyof HTMLElementTagNameMap>(tag: K, id?: string) {
  const selector = id ? `${tag}#${id}` : tag
  const element = document.querySelector<HTMLElementTagNameMap[K]>(selector)
  if (!element) throw new Error(`Missing settings element: ${selector}`)
  return element
}

const form = required('form')
const save = required('button')
const status = required('span', 'status')
const api = required('input', 'api')
const web = required('input', 'web')
const key = required('input', 'key')
const model = required('input', 'model')
const effort = required('select', 'effort')
const speed = required('select', 'speed')
const prompt = required('textarea', 'prompt')
const triagePrompt = required('textarea', 'triagePrompt')
let previous: SavedSettings | undefined

for (const id of efforts) effort.add(new Option(id || 'Hermes default', id))
for (const [id, label] of Object.entries(speeds)) speed.add(new Option(label, id))
prompt.value = defaultReviewPrompt
triagePrompt.value = defaultTriagePrompt
required('code', 'origin').textContent = `chrome-extension://${chrome.runtime.id}`

function showError(error: unknown) {
  status.className = 'error'
  status.textContent = error instanceof Error ? error.message : 'Chrome could not save these settings.'
}

function populate(config: SavedSettings) {
  previous = config
  for (const field of [api, web, key, model, effort, speed]) field.value = config[field.id as keyof SavedSettings] ?? ''
  prompt.value = config.prompt ?? defaultReviewPrompt
  triagePrompt.value = config.triagePrompt ?? defaultTriagePrompt
}

async function load() {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
  const { config } = await chrome.storage.local.get('config')
  if (config) populate(config as SavedSettings)
  save.disabled = false
}

form.addEventListener('input', () => {
  status.textContent = ''
})
api.addEventListener('input', () => {
  if (previous && api.value !== previous.api && key.value === previous.key) key.value = ''
})

form.addEventListener('submit', async (event) => {
  event.preventDefault()
  if (save.disabled) return
  save.disabled = true
  try {
    const next = settings({
      api: api.value,
      web: web.value,
      model: model.value,
      effort: effort.value,
      speed: speed.value,
      key: key.value,
      prompt: prompt.value,
      triagePrompt: triagePrompt.value,
    })
    const origins = [hostPattern(next.api)]
    // Chrome requires the permission request to originate in the submit gesture.
    if (!(await chrome.permissions.request({ origins }))) {
      throw new Error('Select Save settings and allow Chrome to access the Hermes API.')
    }
    const stale = previous ? previousPermissions(previous).filter((old) => !origins.includes(old)) : []
    const scope =
      previous && previous.api === next.api && previous.key === next.key ? previous.scope : crypto.randomUUID()
    const config = { ...next, scope }
    await chrome.storage.local.set({ config })
    populate(config)
    status.className = ''
    status.textContent = 'Settings saved. Refresh open GitHub tabs to load the extension.'
    if (stale.length) {
      await chrome.permissions.remove({ origins: stale }).catch(() => {
        status.textContent = 'Saved. Remove the old host permission in Chrome.'
      })
    }
  } catch (error) {
    showError(error)
  } finally {
    save.disabled = false
  }
})

void load().catch(showError)
