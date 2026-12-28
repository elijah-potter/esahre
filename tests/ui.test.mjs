import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

const require = createRequire(import.meta.url)
const { JSDOM } = require('jsdom')
const { build } = require('vite')
const pr = 'https://github.com/Automattic/harper/pull/5331'

async function bundle(entry) {
  const [out] = await build({
    configFile: false,
    logLevel: 'error',
    resolve: { alias: { marked: require.resolve('marked'), dompurify: require.resolve('dompurify') } },
    build: { write: false, lib: { entry, formats: ['iife'], name: 'test' } },
  })
  return out.output.find((file) => file.type === 'chunk').code
}

// jsdom uses no live accounts and does not execute any page scripts.
async function page(t, html, url) {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true })
  const media = Object.assign(new dom.window.EventTarget(), { matches: true })
  dom.window.matchMedia = () => media
  t.after(() => {
    dom.window.dispatchEvent(new dom.window.Event('pagehide'))
    dom.window.close()
  })
  return dom.window
}

function capturePanels(win) {
  const roots = []
  const attach = win.Element.prototype.attachShadow
  win.Element.prototype.attachShadow = function (opts) {
    const root = attach.call(this, opts)
    roots.push(root)
    return root
  }
  return roots
}

function captureButtons(win) {
  const clickHandlers = new Map()
  const on = win.HTMLButtonElement.prototype.addEventListener
  win.HTMLButtonElement.prototype.addEventListener = function (name, listener, opts) {
    if (name === 'click') clickHandlers.set(this.className || this.textContent, { element: this, listener })
    return on.call(this, name, listener, opts)
  }
  return clickHandlers
}

test('GitHub navigation mounts one control and drops a late result for a different PR', async (t) => {
  const win = await page(
    t,
    '<main><div data-component="PageHeader"><h1>Title</h1></div></main>',
    'https://github.com/Automattic/harper',
  )
  const calls = []
  const roots = capturePanels(win)
  win.chrome = { runtime: { sendMessage: (req) => new Promise((resolve) => calls.push({ ...req, resolve })) } }
  win.eval(await bundle('src/content.ts'))
  assert.equal(calls.length, 0)
  async function visit(url) {
    win.history.pushState({}, '', url)
    win.document.dispatchEvent(new win.Event('turbo:load'))
    win.document.querySelector('main').append(' ')
    await delay(30)
  }
  await visit(pr)
  await visit(`${pr}/files`)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].action, 'status')
  assert.equal(calls[0].pr, pr)
  await visit(`${pr}1`)
  assert.equal(calls.length, 2)
  calls[0].resolve({ phase: 'complete', text: 'wrong PR' })
  calls[1].resolve({
    phase: 'complete',
    text: '**Good**\n\n`code` [unsafe](javascript:alert) ![tracker](https://example.org/a.png) <script>alert()</script>',
  })
  await delay(30)
  const box = roots.at(-1)
  assert.equal(box.querySelector('strong')?.textContent, 'Good')
  assert.ok(!box.textContent.includes('wrong PR'))
  assert.equal(box.querySelector('script,img,[onerror],a[href^="javascript:"]'), null)
  assert.ok([...box.querySelectorAll('button')].some((b) => !b.hidden && b.textContent.includes('Open session')))
  await visit('https://github.com/Automattic/harper/issues')
  assert.equal(box.host.isConnected, false)
  await visit(`${pr}/commits`)
  assert.deepEqual(
    calls.map((call) => call.action),
    ['status', 'status', 'status'],
  )
  calls.at(-1).resolve({ phase: 'complete', text: 'Prior answer', savedAt: Date.now() })
  await delay(15)
  const restored = roots.at(-1)
  assert.equal(restored.querySelector('article').textContent.trim(), 'Prior answer')
  assert.equal(restored.querySelector('.open').hidden, false)
  assert.match(restored.querySelector('[role=status]').textContent, /saved/i)
})

test('The same panel moves between the conversation column and the header fallback', async (t) => {
  const win = await page(
    t,
    `<main>
    <h1>Title</h1>
    <div>
      <div data-component="SplitPageLayout.Content">Conversation</div>
      <div data-position="end">
        <div id="pr-conversation-sidebar" data-component="SplitPageLayout.Pane">Metadata</div>
      </div>
    </div>
  </main>`,
    pr,
  )
  const calls = []
  win.chrome = {
    runtime: {
      sendMessage: async (request) => {
        calls.push({ ...request })
        return { phase: 'complete', text: 'Saved review' }
      },
    },
  }
  win.eval(await bundle('src/content.ts'))
  const { document } = win
  const pane = document.querySelector('[data-position="end"]')
  const header = document.querySelector('h1')
  const panel = pane.nextElementSibling
  assert.ok(panel?.matches('aside.hermes-pr-review-column[aria-label="Hermes review"]'))

  const media = win.matchMedia()
  media.matches = false
  media.dispatchEvent(new win.Event('change'))
  assert.equal(header.nextElementSibling, panel)
  assert.equal(panel.classList.contains('hermes-pr-review-column'), false)

  media.matches = true
  media.dispatchEvent(new win.Event('change'))
  assert.equal(pane.nextElementSibling, panel)

  const visit = (url) => {
    win.history.pushState({}, '', url)
    document.dispatchEvent(new win.Event('turbo:load'))
  }
  visit(`${pr}/files`)
  assert.equal(header.nextElementSibling, panel)
  visit(pr)
  assert.equal(pane.nextElementSibling, panel)

  pane.remove()
  await delay(15)
  assert.equal(header.nextElementSibling, panel)
  assert.equal(document.querySelectorAll('aside[aria-label="Hermes review"]').length, 1)
  assert.deepEqual(calls, [{ action: 'status', pr }])
})

test('Remote options request only the API host, restrict storage, and never copy the key to another address', async (t) => {
  const win = await page(t, await readFile('src/options.html', 'utf8'), 'https://extension.test/src/options.html')
  let saved,
    trusted = false,
    allowed = false
  const origins = []
  win.chrome = {
    runtime: { id: 'unit-extension' },
    storage: {
      local: {
        get: async () => ({}),
        setAccessLevel: async (obj) => {
          trusted = obj.accessLevel === 'TRUSTED_CONTEXTS'
        },
        set: async (data) => {
          assert.ok(trusted)
          saved = data.config
        },
      },
    },
    permissions: {
      request: async (arg) => {
        origins.push(...arg.origins)
        return allowed
      },
      remove: async () => true,
    },
  }
  win.eval(await bundle('src/options.ts'))
  await delay(10)
  const field = (id) => win.document.getElementById(id)
  assert.ok(field('api'))
  assert.equal(field('key').type, 'password')
  assert.ok(field('origin').textContent.includes('chrome-extension://unit-extension'))
  field('api').value = 'https://server.example:9111/p/work'
  field('web').value = 'https://web.example'
  field('key').value = 'fixture-only'
  field('effort').value = 'high'
  field('speed').value = 'priority'
  field('prompt').value = 'Check tests.'
  assert.equal(field('triagePrompt').value, 'Triage all open PRs in the repository linked below.')
  field('triagePrompt').value = 'Sort by urgency.'
  field('model').value = 'model-a'
  const save = async () => {
    win.document.querySelector('form').requestSubmit()
    await delay(15)
  }
  await save()
  assert.equal(saved, undefined)
  allowed = true
  await save()
  assert.deepEqual(origins, ['https://server.example:9111/*', 'https://server.example:9111/*'])
  assert.equal(saved.web, 'https://web.example')
  assert.equal(saved.effort, 'high')
  assert.equal(saved.speed, 'priority')
  assert.equal(saved.prompt, 'Check tests.')
  assert.equal(saved.triagePrompt, 'Sort by urgency.')
  assert.equal(saved.model, 'model-a')
  assert.equal(saved.key, 'fixture-only')
  const scope = saved.scope
  assert.ok(scope)
  field('speed').value = ''
  field('prompt').value = ''
  await save()
  assert.equal(saved.scope, scope)
  assert.equal(saved.prompt, undefined)
  assert.match(field('prompt').value, /simplicity and verifiability/)
  assert.equal(saved.triagePrompt, 'Sort by urgency.')
  field('prompt').value = 'Check tests.'
  field('triagePrompt').value = '  '
  await save()
  assert.equal(saved.prompt, 'Check tests.')
  assert.equal(saved.triagePrompt, undefined)
  assert.equal(field('triagePrompt').value, 'Triage all open PRs in the repository linked below.')
  field('api').value = 'https://elsewhere.example'
  field('api').dispatchEvent(new win.Event('input', { bubbles: true }))
  assert.equal(field('key').value, '')
})

test('A Markdown fence around an entire review does not hide formatted text or code', async (t) => {
  const win = await page(t, '<main><h1>Title</h1></main>', pr)
  const panels = capturePanels(win)
  const text = '```markdown\n## Summary\n\nUse `const`.\n```'
  win.chrome = { runtime: { sendMessage: async () => ({ phase: 'complete', text }) } }
  win.eval(await bundle('src/content.ts'))
  await delay(5)
  const result = panels[0].querySelector('article')
  assert.equal(result.querySelector('h2').textContent, 'Summary')
  assert.equal(result.querySelector('code').textContent, 'const')
})

test('The PR list queues only selected reviews and disables saved and queued rows', async (t) => {
  const states = { [pr]: 'idle', [`${pr}1`]: 'complete' }
  const links = Object.keys(states).map(
    (url) => `<li><a data-testid="listitem-title-link" href="${url}">Title</a></li>`,
  )
  const win = await page(t, `<ul role="list">${links.join('')}</ul>`, 'https://github.com/Automattic/harper/pulls')
  const panels = capturePanels(win)
  const buttons = captureButtons(win)
  const starts = []
  win.chrome = {
    runtime: {
      sendMessage: async ({ action, prs }) => {
        if (action === 'batch-start') {
          starts.push([...prs])
          states[pr] = 'queued'
          return { states, queued: 1 }
        }
        return { states }
      },
    },
  }
  win.eval(await bundle('src/content.ts'))
  await delay(5)
  const [controls, first, saved] = panels
  const { element, listener } = buttons.get('Review selected')
  assert.ok(element.disabled && saved.querySelector('input').disabled)
  first.querySelector('input').click()
  assert.ok(!element.disabled)
  element.click()
  assert.deepEqual(starts, [])
  await listener({ isTrusted: true })
  assert.deepEqual(starts, [[pr]])
  assert.ok(element.disabled && first.querySelector('input').disabled)
  assert.match(controls.querySelector('[role=status]').textContent, /1 queued/)
})

test('Triage starts once from an empty filtered PR list and restores its result on return', async (t) => {
  const url = 'https://github.com/Automattic/harper/pulls?q=is%3Aclosed&page=2'
  const win = await page(
    t,
    '<main><div style="display: contents"><div id="pr-list-view-container"><ul role="list" data-listview-component="items-list"></ul></div></div></main>',
    url,
  )
  const panels = capturePanels(win)
  const buttons = captureButtons(win)
  const calls = []
  const triage = 'https://github.com/automattic/harper/pulls'
  let view = { phase: 'idle' }
  win.chrome = {
    runtime: {
      sendMessage: async (request) => {
        calls.push({ ...request })
        if (request.action === 'review') view = { phase: 'complete', text: '## Triage ready' }
        return view
      },
    },
  }
  win.eval(await bundle('src/content.ts'))
  const { element, listener } = buttons.get('Triage all')
  assert.ok(buttons.get('Review selected').element.disabled)
  element.click()
  assert.deepEqual(calls, [{ action: 'status', triage }])
  assert.equal(win.document.querySelector('.hermes-pr-triage'), null)
  listener({ isTrusted: true })
  listener({ isTrusted: true })
  await delay(5)
  const host = win.document.querySelector('.hermes-pr-triage')
  assert.equal(host.nextElementSibling.firstElementChild.id, 'pr-list-view-container')
  assert.equal(element.getAttribute('aria-expanded'), 'true')
  assert.equal(panels[1].querySelector('article h2').textContent, 'Triage ready')
  win.history.pushState({}, '', pr)
  win.document.dispatchEvent(new win.Event('turbo:load'))
  assert.ok(!host.isConnected)
  win.history.pushState({}, '', url)
  win.document.dispatchEvent(new win.Event('turbo:load'))
  await delay(5)
  assert.equal(win.document.querySelectorAll('.hermes-pr-triage').length, 1)
  assert.equal(panels.at(-1).querySelector('article h2').textContent, 'Triage ready')
  assert.deepEqual(calls, [
    { action: 'status', triage },
    { action: 'review', triage },
    { action: 'status', triage },
  ])
})

test('Retry reconnects an interrupted request but a terminal failure offers a new review', async (t) => {
  const win = await page(t, '<main><h1>Title</h1></main>', pr)
  const buttons = captureButtons(win)
  const views = [
    { phase: 'retry', message: 'Interrupted' },
    { phase: 'failed', message: 'Expired' },
  ]
  win.chrome = { runtime: { sendMessage: async () => views.shift() } }
  win.eval(await bundle('src/content.ts'))
  await delay(5)
  const { element, listener } = buttons.get('review')
  assert.equal(element.textContent, 'Retry')
  listener({ isTrusted: true })
  await delay(5)
  assert.equal(element.textContent, 'Start new review')
})

test('The controls require deliberate clicks, poll to completion, and open without another review', async (t) => {
  const win = await page(t, '<main><h1>Title</h1></main>', pr)
  const requests = []
  const clickHandlers = captureButtons(win)
  let poll
  const realTimeout = win.setTimeout.bind(win)
  win.setTimeout = (fn, delay) => {
    if (delay !== 2500) return realTimeout(fn, delay)
    poll = fn
    return 1
  }
  win.chrome = {
    runtime: {
      sendMessage: async ({ action }) => {
        requests.push(action)
        if (requests.length === 1) return { phase: 'idle' }
        if (action === 'review') return { phase: 'running', message: 'Reviewing…' }
        return { phase: 'complete', text: 'Review test' }
      },
    },
  }
  win.eval(await bundle('src/content.ts'))
  await delay(5)
  const submit = clickHandlers.get('review')
  const open = clickHandlers.get('open')
  assert.ok(open.element.hidden)
  submit.element.click() // Synthetic page events must not spend a model call.
  assert.deepEqual(requests, ['status'])
  // Unit invocation of the listener, not a real Chrome click.
  submit.listener({ isTrusted: true })
  submit.listener({ isTrusted: true })
  await delay(5)
  assert.ok(submit.element.disabled && open.element.hidden)
  poll()
  await delay(5)
  assert.ok(!submit.element.disabled && !open.element.hidden)
  open.listener({ isTrusted: true })
  assert.deepEqual(requests, ['status', 'review', 'status', 'open'])
  await delay(5)
  assert.equal(submit.element.textContent, 'Review again')
  submit.listener({ isTrusted: true })
  assert.equal(requests.at(-1), 'again')
})
