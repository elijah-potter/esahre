import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { JSDOM } from 'jsdom'
import { bundle } from '../vite.config.ts'

const pr = 'https://github.com/Automattic/harper/pull/5331'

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

function captureTrustedClick(win) {
  const handlers = new Map()
  const on = win.ShadowRoot.prototype.addEventListener
  win.ShadowRoot.prototype.addEventListener = function (name, listener, opts) {
    if (name === 'click' && opts !== true && !opts?.capture) handlers.set(this, listener)
    return on.call(this, name, listener, opts)
  }
  return (target) => {
    const root = target.getRootNode()
    handlers.get(root).call(root, { type: 'click', target, isTrusted: true })
  }
}

test('GitHub navigation mounts one control and drops a late result for a different PR', async (t) => {
  const win = await page(
    t,
    '<main><div data-component="PageHeader"><h1>Title</h1></div></main>',
    'https://github.com/Automattic/harper',
  )
  const calls = []
  const roots = capturePanels(win)
  win.chrome = {
    runtime: {
      sendMessage: (req) =>
        req.kind === 'diagnosis' ? { phase: 'idle' } : new Promise((resolve) => calls.push({ ...req, resolve })),
    },
  }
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
        if (request.kind === 'diagnosis') return { phase: 'idle' }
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
  const set = (id, value) => {
    const el = field(id)
    el.value = value
    el.dispatchEvent(new win.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  }
  assert.ok(field('api'))
  assert.equal(field('key').type, 'password')
  assert.ok(field('origin').textContent.includes('chrome-extension://unit-extension'))
  set('api', 'https://server.example:9111/p/work')
  set('web', 'https://web.example')
  set('key', 'fixture-only')
  set('effort', 'high')
  set('speed', 'priority')
  set('prompt', 'Check tests.')
  assert.equal(field('triagePrompt').value, 'Triage all open PRs in the repository linked below.')
  set('triagePrompt', 'Sort by urgency.')
  set('model', 'model-a')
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
  set('speed', '')
  set('prompt', '')
  await save()
  assert.equal(saved.scope, scope)
  assert.equal(saved.prompt, undefined)
  assert.match(field('prompt').value, /simplicity and verifiability/)
  assert.equal(saved.triagePrompt, 'Sort by urgency.')
  set('prompt', 'Check tests.')
  set('triagePrompt', '  ')
  await save()
  assert.equal(saved.prompt, 'Check tests.')
  assert.equal(saved.triagePrompt, undefined)
  assert.equal(field('triagePrompt').value, 'Triage all open PRs in the repository linked below.')
  set('api', 'https://elsewhere.example')
  await delay(0)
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
  const trustedClick = captureTrustedClick(win)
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
  const element = controls.querySelector('button')
  assert.ok(element.disabled && saved.querySelector('input').disabled)
  first.querySelector('input').click()
  await delay(0)
  assert.ok(!element.disabled)
  element.click()
  assert.deepEqual(starts, [])
  trustedClick(element)
  await delay(0)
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
  const trustedClick = captureTrustedClick(win)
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
  const [reviewSplit, triageSplit] = panels[0].querySelectorAll('.split')
  const review = reviewSplit.querySelector('.review')
  const element = triageSplit.querySelector('.review')
  assert.ok(review.disabled)
  assert.equal(panels[0].querySelector('.diagnose'), null)
  element.click()
  assert.deepEqual(calls, [{ action: 'status', triage }])
  assert.equal(win.document.querySelector('.hermes-pr-triage'), null)
  trustedClick(element)
  trustedClick(element)
  await delay(5)
  const host = win.document.querySelector('.hermes-pr-triage')
  assert.equal(host.nextElementSibling.firstElementChild.id, 'pr-list-view-container')
  assert.ok(triageSplit.querySelector('.picker-toggle'))
  assert.equal(panels[1].querySelector('article h2').textContent, 'Triage ready')
  assert.equal(panels[1].querySelector('.diagnose'), null)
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

test('The triage toolbar applies a choice to both the first run and a rerun', async (t) => {
  const win = await page(
    t,
    '<main id="repo-content-pjax-container"></main>',
    'https://github.com/Automattic/harper/pulls',
  )
  const panels = capturePanels(win)
  const click = captureTrustedClick(win)
  const starts = []
  let discovery = 0
  win.chrome = {
    runtime: {
      sendMessage: async (request) => {
        if (request.action === 'models') return { models: ++discovery === 1 ? [] : ['picked'] }
        if (request.action === 'status') return { phase: 'idle' }
        starts.push(request)
        return { phase: 'complete', text: 'Triage ready' }
      },
    },
  }
  win.eval(await bundle('src/content.ts'))
  await delay(0)
  const split = panels[0].querySelectorAll('.split')[1]
  const arrow = split.querySelector('.picker-toggle')
  click(arrow)
  await delay(0)
  assert.match(split.querySelector('[role=status]').textContent, /No models available/)
  click(arrow)
  for (const [action, speed] of [
    ['review', 'priority'],
    ['again', 'normal'],
  ]) {
    click(arrow)
    await delay(0)
    const [model, effort, tier] = split.querySelectorAll('select')
    for (const [select, value] of [
      [model, 'picked'],
      [effort, 'high'],
      [tier, speed],
    ]) {
      select.value = value
      select.dispatchEvent(new win.Event('change'))
    }
    click(split.querySelector('.review'))
    await delay(0)
    assert.equal(starts.at(-1).action, action)
    assert.deepEqual({ ...starts.at(-1).choice }, { model: 'picked', effort: 'high', speed })
  }
  assert.equal(starts.length, 2)
  assert.equal(discovery, 2)
})

test('Retry reconnects an interrupted request but a terminal failure offers a new review', async (t) => {
  const win = await page(t, '<main><h1>Title</h1></main>', pr)
  const panels = capturePanels(win)
  const trustedClick = captureTrustedClick(win)
  const views = [
    { phase: 'retry', message: 'Interrupted' },
    { phase: 'failed', message: 'Expired' },
  ]
  win.chrome = {
    runtime: { sendMessage: async ({ kind }) => (kind === 'diagnosis' ? { phase: 'idle' } : views.shift()) },
  }
  win.eval(await bundle('src/content.ts'))
  await delay(5)
  const element = panels[0].querySelector('.review')
  assert.equal(element.textContent.trim(), 'Retry')
  trustedClick(element)
  await delay(5)
  assert.equal(element.textContent.trim(), 'Start new review')
})

test('The controls require deliberate clicks, poll to completion, and open without another review', async (t) => {
  const win = await page(t, '<main><h1>Title</h1></main>', pr)
  const requests = []
  const panels = capturePanels(win)
  const trustedClick = captureTrustedClick(win)
  let poll
  const realTimeout = win.setTimeout.bind(win)
  win.setTimeout = (fn, delay) => {
    if (delay !== 2500) return realTimeout(fn, delay)
    poll = fn
    return 1
  }
  win.chrome = {
    runtime: {
      sendMessage: async ({ action, kind }) => {
        if (kind === 'diagnosis') return { phase: 'idle' }
        requests.push(action)
        if (requests.length === 1) return { phase: 'idle' }
        if (action === 'review') return { phase: 'running', message: 'Reviewing…' }
        return { phase: 'complete', text: 'Review test' }
      },
    },
  }
  win.eval(await bundle('src/content.ts'))
  await delay(5)
  const submit = panels[0].querySelector('.review')
  const open = panels[0].querySelector('.open')
  assert.ok(open.hidden)
  submit.click()
  assert.deepEqual(requests, ['status'])
  trustedClick(submit)
  trustedClick(submit)
  await delay(5)
  assert.ok(submit.disabled && open.hidden)
  poll()
  await delay(5)
  assert.ok(!submit.disabled && !open.hidden)
  trustedClick(open)
  assert.deepEqual(requests, ['status', 'review', 'status', 'open'])
  await delay(5)
  assert.equal(submit.textContent.trim(), 'Review again')
  trustedClick(submit)
  assert.equal(requests.at(-1), 'again')
})

test('The Checks tab runs and displays a diagnosis without replacing the review', async (t) => {
  const win = await page(t, '<main><h1>Title</h1></main>', `${pr}/checks`)
  const panels = capturePanels(win)
  const click = captureTrustedClick(win)
  const requests = []
  let finish
  win.chrome = {
    runtime: {
      sendMessage: async ({ action, kind, pr }) => {
        if (kind !== 'diagnosis') return { phase: 'complete', text: 'Saved review' }
        requests.push({ action, pr })
        if (action === 'review')
          return new Promise((resolve) => {
            finish = resolve
          })
        return { phase: 'idle' }
      },
    },
  }
  win.eval(await bundle('src/content.ts'))
  await delay(0)
  const panel = panels[0]
  const button = panel.querySelector('.diagnose')
  assert.equal(button.textContent.trim(), 'Diagnose Actions')
  button.click()
  assert.deepEqual(requests, [{ action: 'status', pr }])
  click(button)
  click(button)
  await delay(0)
  assert.ok(button.disabled)
  assert.equal(panel.querySelector('[role=status][aria-label="Actions diagnosis"]').textContent, 'Diagnosing actions…')
  assert.equal(panel.querySelector('article[aria-label="Hermes review"]').textContent.trim(), 'Saved review')
  finish({ phase: 'complete', text: '**Test failed**' })
  await delay(0)
  assert.ok(!button.disabled)
  assert.equal(panel.querySelector('article[aria-label="Actions diagnosis"] strong').textContent, 'Test failed')
  click([...panel.querySelectorAll('.open')].find((element) => element.textContent.trim() === 'Open diagnosis session'))
  await delay(0)
  click(button)
  assert.deepEqual(requests, [
    { action: 'status', pr },
    { action: 'review', pr },
    { action: 'open', pr },
    { action: 'again', pr },
  ])
})

test('The review picker offers model, effort and speed for a single review', async (t) => {
  const win = await page(t, '<main><h1>Title</h1></main>', pr)
  const panels = capturePanels(win)
  const trustedClick = captureTrustedClick(win)
  const requests = []
  win.chrome = {
    runtime: {
      sendMessage: async (request) => {
        requests.push(request)
        if (request.action === 'models') return { models: ['hermes-large', 'hermes-mini'] }
        return request.action === 'status' ? { phase: 'idle' } : { phase: 'complete', text: 'Ready' }
      },
    },
  }
  win.eval(await bundle('src/content.ts'))
  await delay(5)
  const [submit, toggle] = panels[0].querySelectorAll('.split button')
  assert.equal(panels[0].querySelector('.picker'), null)
  trustedClick(toggle)
  await delay(5)
  const picker = panels[0].querySelector('.picker')
  assert.ok(picker)
  const [model, effort, speed] = picker.querySelectorAll('select')
  assert.deepEqual(
    [...model.options].map((option) => option.value),
    ['', 'hermes-large', 'hermes-mini'],
  )
  assert.deepEqual(
    [...effort.options].map((option) => option.value),
    ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
  )
  assert.deepEqual(
    [...speed.options].map((option) => option.value),
    ['', 'normal', 'priority', 'ultrafast'],
  )
  model.value = 'hermes-mini'
  model.dispatchEvent(new win.Event('change'))
  speed.value = 'priority'
  speed.dispatchEvent(new win.Event('change'))
  trustedClick(submit)
  await delay(5)
  const last = requests.at(-1)
  assert.equal(last.action, 'review')
  assert.equal(last.pr, pr)
  assert.deepEqual({ ...last.choice }, { model: 'hermes-mini', effort: '', speed: 'priority' })
  assert.equal(panels[0].querySelector('.picker'), null)
  trustedClick(toggle)
  await delay(5)
  const resetModel = panels[0].querySelector('.picker select')
  assert.equal(resetModel.value, '')
  assert.equal(requests.filter(({ action }) => action === 'models').length, 1)
  resetModel.dispatchEvent(new win.Event('click', { bubbles: true, composed: true, cancelable: true }))
  await delay(0)
  assert.equal(toggle.getAttribute('aria-expanded'), 'true')
  resetModel.focus()
  resetModel.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }))
  await delay(0)
  assert.equal(toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(panels[0].activeElement, toggle)
  trustedClick(toggle)
  await delay(0)
  win.document.querySelector('h1').click()
  await delay(0)
  assert.equal(toggle.getAttribute('aria-expanded'), 'false')
})
