import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { JSDOM } from 'jsdom'
import { test } from 'vitest'
import { bundle } from '../vite.config.ts'

const pr = 'https://github.com/Automattic/harper/pull/5331'
const promptSettings = (prompts = {}) => ({ kind: 'getPromptSettings', prompts })
const history = (...sessions) => ({ kind: 'listSessions', sessions })
const complete = (text, id = 'saved') => ({ id, phase: 'complete', text })

// jsdom uses no live accounts and does not execute any page scripts.
async function page(t, html, url) {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true })
  const media = Object.assign(new dom.window.EventTarget(), { matches: true })
  dom.window.matchMedia = () => media
  t.onTestFinished(() => {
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
    runtime: { sendMessage: (req) => new Promise((resolve) => calls.push({ ...req, resolve })) },
  }
  win.eval(await bundle('src/content/index.ts'))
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
  assert.equal(calls[0].kind, 'listSessions')
  assert.equal(calls[0].seedUrl, pr)
  await visit(`${pr}1`)
  assert.equal(calls.length, 2)
  calls[0].resolve(history(complete('wrong PR')))
  calls[1].resolve(
    history(
      complete(
        '**Good**\n\n`code` [unsafe](javascript:alert) ![tracker](https://example.org/a.png) <script>alert()</script>',
      ),
    ),
  )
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
    calls.map((call) => call.kind),
    ['listSessions', 'listSessions', 'listSessions'],
  )
  calls.at(-1).resolve(history(complete('Prior answer')))
  await delay(15)
  const restored = roots.at(-1)
  assert.equal(restored.querySelector('article').textContent.trim(), 'Prior answer')
  assert.equal(restored.querySelector('.open').hidden, false)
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
        return history(complete('Saved review'))
      },
    },
  }
  win.eval(await bundle('src/content/index.ts'))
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
  assert.deepEqual(calls, [{ kind: 'listSessions', seedUrl: pr }])
})

test('Remote options request only the API host, restrict storage, and never copy the key to another address', async (t) => {
  const optionsPage = 'src/options/index.html'
  const win = await page(t, await readFile(optionsPage, 'utf8'), `https://extension.test/${optionsPage}`)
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
  win.eval(await bundle('src/options/index.ts'))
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
  assert.match(field('diagnosisPrompt').value, /Diagnose the GH Actions run/)
  set('diagnosisPrompt', 'Check the build logs.')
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
  assert.equal(saved.diagnosisPrompt, 'Check the build logs.')
  assert.equal(saved.triagePrompt, 'Sort by urgency.')
  assert.equal(saved.model, 'model-a')
  assert.equal(saved.key, 'fixture-only')
  const scope = saved.scope
  assert.ok(scope)
  set('speed', '')
  set('prompt', '')
  set('diagnosisPrompt', '  ')
  await save()
  assert.equal(saved.scope, scope)
  assert.equal(saved.prompt, undefined)
  assert.equal(saved.diagnosisPrompt, undefined)
  assert.match(field('prompt').value, /simplicity and verifiability/)
  assert.match(field('diagnosisPrompt').value, /Diagnose the GH Actions run/)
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
  win.chrome = { runtime: { sendMessage: async () => history(complete(text)) } }
  win.eval(await bundle('src/content/index.ts'))
  await delay(5)
  const result = panels[0].querySelector('article')
  assert.equal(result.querySelector('h2').textContent, 'Summary')
  assert.equal(result.querySelector('code').textContent, 'const')
})

test('The PR list can submit completed rows and disables rows with active runs', async (t) => {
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
      sendMessage: async ({ kind, items }) => {
        if (kind === 'getPromptSettings') return promptSettings({ review: 'Check batch tests.' })
        if (kind === 'startBatch') {
          starts.push([...items].map((item) => ({ ...item })))
          states[`${pr}1`] = 'running'
          return { kind, accepted: 1, failed: 0, unconfirmed: 0, skipped: 0 }
        }
        return kind === 'listSessions' ? history() : { kind, states }
      },
    },
  }
  win.eval(await bundle('src/content/index.ts'))
  await delay(5)
  const [controls, first, saved] = panels
  const element = controls.querySelector('button')
  assert.ok(element.disabled && !saved.querySelector('input').disabled)
  saved.querySelector('input').click()
  await delay(0)
  assert.ok(!element.disabled)
  element.click()
  assert.deepEqual(starts, [])
  trustedClick(element)
  await delay(0)
  assert.deepEqual(starts, [[{ seedUrl: `${pr}1`, input: `Check batch tests.\n\n${pr}1` }]])
  assert.ok(element.disabled && saved.querySelector('input').disabled)
  assert.ok(!first.querySelector('input').disabled)
  assert.match(controls.querySelector('[role=status]').textContent, /Accepted by Hermes: 1/)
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
  let sessions = history()
  win.chrome = {
    runtime: {
      sendMessage: async (request) => {
        calls.push({ ...request })
        if (request.kind === 'getPromptSettings') return promptSettings({ triage: 'Sort by urgency.' })
        if (request.kind === 'startSession') {
          sessions = history(complete('## Triage ready', 'triage'))
          return { kind: request.kind, sessionId: 'triage' }
        }
        return sessions
      },
    },
  }
  win.eval(await bundle('src/content/index.ts'))
  const [reviewSplit, triageSplit] = panels[0].querySelectorAll('.split')
  const review = reviewSplit.querySelector('.review')
  const element = triageSplit.querySelector('.review')
  assert.ok(review.disabled)
  assert.equal(panels[0].querySelector('.diagnose'), null)
  element.click()
  assert.deepEqual(calls, [{ kind: 'listSessions', seedUrl: triage }])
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
  const starts = calls.filter(({ kind }) => kind === 'startSession')
  assert.equal(starts.length, 1)
  assert.equal(starts[0].input, `Sort by urgency.\n\n${triage}`)
  assert.ok(calls.filter(({ kind }) => kind === 'listSessions').some(({ seedUrl }) => seedUrl === triage))
})

test('The newest triage is shown above history and each action uses its own session', async (t) => {
  const listUrl = 'https://github.com/Automattic/harper/pulls'
  const win = await page(t, '<main id="repo-content-pjax-container"></main>', listUrl)
  const panels = capturePanels(win)
  const click = captureTrustedClick(win)
  const requests = []
  const earlierPr = `${pr.toLowerCase()}1`
  const latestPr = `${pr.toLowerCase()}2`
  const otherPr = 'https://github.com/another/repo/pull/11'
  const earlierAt = Date.UTC(2026, 4, 1, 12)
  const latestAt = Date.UTC(2026, 4, 2, 12)
  const earlier = { ...complete(`Earlier answer: [PR](${earlierPr})`, 'earlier'), startedAt: earlierAt }
  const latest = {
    ...complete(
      `Latest answer: [PR](${latestPr}/files), [duplicate](${latestPr}), ${otherPr}, [external](https://example.com/a/b/pull/1), [unsafe](javascript:alert)`,
      'latest',
    ),
    startedAt: latestAt,
  }
  win.chrome = {
    runtime: {
      sendMessage: async (request) => {
        if (request.kind === 'listSessions') return history(earlier, complete('Undated answer', 'undated'), latest)
        requests.push(structuredClone(request))
        if (request.kind === 'getPromptSettings') return { kind: request.kind, prompts: { review: 'Check the tests.' } }
        if (request.kind === 'startBatch') {
          return { kind: request.kind, accepted: 1, failed: 0, unconfirmed: 0, skipped: 0 }
        }
        return { kind: request.kind }
      },
    },
  }
  win.eval(await bundle('src/content/index.ts'))
  await delay(5)
  const panel = panels.find((root) => root.host.matches('.hermes-pr-triage'))
  const primary = panel.querySelector('.latest-triage')
  assert.match(primary.querySelector('article').textContent, /Latest answer/)
  assert.equal(primary.querySelector('time').getAttribute('datetime'), new Date(latestAt).toISOString())
  assert.equal(panel.querySelectorAll('article').length, 1)
  const [olderRow, undatedRow] = panel.querySelectorAll('.triage-history tbody tr')
  assert.equal(olderRow.querySelector('time').getAttribute('datetime'), new Date(earlierAt).toISOString())
  assert.match(undatedRow.textContent, /Start time unknown/)
  assert.equal(undatedRow.querySelector('.open-prs'), null)
  assert.equal(undatedRow.querySelector('.open-review-prs'), null)
  const reviewLatest = primary.querySelector('.open-review-prs')
  const reviewEarlier = olderRow.querySelector('.open-review-prs')
  primary.querySelector('.open-prs').click()
  reviewLatest.click()
  assert.deepEqual(requests, [])
  click(primary.querySelector('.open-prs'))
  click(olderRow.querySelector('.open'))
  click(olderRow.querySelector('.open-prs'))
  await delay(0)
  assert.deepEqual(requests, [
    { kind: 'openTriagePullRequests', urls: [latestPr, otherPr] },
    { kind: 'openSession', sessionId: 'earlier' },
    { kind: 'openTriagePullRequests', urls: [earlierPr] },
  ])
  requests.length = 0
  click(reviewLatest)
  click(reviewLatest)
  await delay(0)
  assert.match(panel.textContent, /Accepted by Hermes: 1\./)
  click(reviewEarlier)
  await delay(0)
  assert.deepEqual(requests, [
    { kind: 'openTriagePullRequests', urls: [latestPr, otherPr] },
    { kind: 'getPromptSettings' },
    { kind: 'startBatch', items: [{ seedUrl: latestPr, input: `Check the tests.\n\n${latestPr}` }], choice: undefined },
    { kind: 'openTriagePullRequests', urls: [earlierPr] },
    { kind: 'getPromptSettings' },
    {
      kind: 'startBatch',
      items: [{ seedUrl: earlierPr, input: `Check the tests.\n\n${earlierPr}` }],
      choice: undefined,
    },
  ])
  assert.match(primary.querySelector('article').textContent, /Latest answer/)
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
        if (request.kind === 'listModels') {
          discovery++
          if (discovery === 1) return { kind: request.kind, models: [] }
          if (discovery === 2) return { kind: 'error', message: 'Cannot reach Hermes.' }
          return { kind: request.kind, models: [{ id: 'picked', provider: 'first', label: 'picked — First' }] }
        }
        if (request.kind === 'listSessions') return history()
        if (request.kind === 'getPromptSettings') return promptSettings()
        starts.push(request)
        return { kind: request.kind, sessionId: `triage-${starts.length}` }
      },
    },
  }
  win.eval(await bundle('src/content/index.ts'))
  await delay(0)
  const split = panels[0].querySelectorAll('.split')[1]
  const arrow = split.querySelector('.picker-toggle')
  click(arrow)
  await delay(0)
  assert.match(split.querySelector('[role=status]').textContent, /No models available/)
  click(arrow)
  click(arrow)
  await delay(0)
  assert.match(split.querySelector('[role=status]').textContent, /Cannot reach Hermes/)
  click(arrow)
  for (const speed of ['priority', 'normal']) {
    click(arrow)
    await delay(0)
    const [model, effort, tier] = split.querySelectorAll('select')
    model.selectedIndex = 1
    model.dispatchEvent(new win.Event('change'))
    for (const [select, value] of [
      [effort, 'high'],
      [tier, speed],
    ]) {
      select.value = value
      select.dispatchEvent(new win.Event('change'))
    }
    click(split.querySelector('.review'))
    await delay(0)
    assert.equal(starts.at(-1).kind, 'startSession')
    assert.equal(
      starts.at(-1).input,
      'Triage all open PRs in the repository linked below.\n\nhttps://github.com/automattic/harper/pulls',
    )
    assert.deepEqual({ ...starts.at(-1).choice }, { model: 'picked', provider: 'first', effort: 'high', speed })
  }
  assert.equal(starts.length, 2)
  assert.equal(discovery, 3)
})

test('The controls require deliberate clicks, poll to completion, and open the session', async (t) => {
  const win = await page(t, '<main><h1>Title</h1></main>', pr)
  const requests = []
  const panels = capturePanels(win)
  const trustedClick = captureTrustedClick(win)
  let poll
  let started = false
  let finished = false
  const realTimeout = win.setTimeout.bind(win)
  win.setTimeout = (fn, delay) => {
    if (delay !== 2500) return realTimeout(fn, delay)
    poll = fn
    return 1
  }
  win.chrome = {
    runtime: {
      sendMessage: async (request) => {
        requests.push({ ...request })
        if (request.kind === 'getPromptSettings') return promptSettings({ review: '  \n ' })
        if (request.kind === 'startSession') {
          started = true
          return { kind: request.kind, sessionId: 'review' }
        }
        if (request.kind === 'openSession') return { kind: request.kind }
        if (!started) return history()
        return finished
          ? history(complete('Review test', 'review'))
          : history({ id: 'review', phase: 'running', message: 'Hermes is working…' })
      },
    },
  }
  win.eval(await bundle('src/content/index.ts'))
  await delay(5)
  const panel = panels[0]
  const submit = panel.querySelector('.review')
  submit.click()
  assert.deepEqual(
    requests.map(({ kind }) => kind),
    ['listSessions'],
  )
  trustedClick(submit)
  trustedClick(submit)
  await delay(5)
  assert.match(panel.textContent, /Hermes is working/)
  const starts = requests.filter(({ kind }) => kind === 'startSession')
  assert.equal(starts.length, 1)
  assert.equal(starts[0].input, `Review this PR for simplicity and verifiability.\n\n${pr}`)
  assert.equal(requests.filter(({ kind }) => kind === 'getPromptSettings').length, 1)
  finished = true
  poll()
  await delay(5)
  assert.equal(panel.querySelector('article').textContent.trim(), 'Review test')
  trustedClick(panel.querySelector('.open'))
  assert.deepEqual(requests.at(-1), { kind: 'openSession', sessionId: 'review' })
})

test('The panel shows an uncertain submission without starting another run', async (t) => {
  const win = await page(t, '<main><h1>Title</h1></main>', pr)
  const panels = capturePanels(win)
  const requests = []
  win.chrome = {
    runtime: {
      sendMessage: async (request) => {
        requests.push(request.kind)
        return history({
          id: 'uncertain',
          phase: 'failed',
          message: 'Submission could not be confirmed. Check Hermes before starting a new run.',
          canOpen: false,
        })
      },
    },
  }
  win.eval(await bundle('src/content/index.ts'))
  await delay(5)
  const panel = panels[0]
  assert.match(panel.textContent, /Submission could not be confirmed/)
  assert.equal(panel.querySelector('.open'), null)
  assert.equal(panel.querySelector('.review').disabled, false)
  assert.deepEqual(requests, ['listSessions'])
})

test('The Checks tab adds a diagnosis with the same session messages and keeps the earlier review', async (t) => {
  const win = await page(t, '<main><h1>Title</h1></main>', `${pr}/checks`)
  const panels = capturePanels(win)
  const click = captureTrustedClick(win)
  const requests = []
  const review = complete('Saved review', 'review')
  let finish
  let finished = false
  win.chrome = {
    runtime: {
      sendMessage: async (request) => {
        requests.push({ ...request })
        if (request.kind === 'openSession') return { kind: request.kind }
        if (request.kind === 'getPromptSettings') return promptSettings({ diagnosis: 'Check the build logs.' })
        if (request.kind === 'startSession') {
          return new Promise((resolve) => {
            finish = () => {
              finished = true
              resolve({ kind: request.kind, sessionId: 'diagnosis' })
            }
          })
        }
        return finished ? history(complete('**Test failed**', 'diagnosis'), review) : history(review)
      },
    },
  }
  win.eval(await bundle('src/content/index.ts'))
  await delay(0)
  const panel = panels[0]
  const button = panel.querySelector('.diagnose')
  button.click()
  assert.deepEqual(requests, [{ kind: 'listSessions', seedUrl: pr }])
  click(button)
  click(button)
  await delay(0)
  assert.ok(button.disabled)
  assert.equal(panel.querySelector('article').textContent.trim(), 'Saved review')
  assert.equal(requests.filter(({ kind }) => kind === 'startSession').length, 1)
  assert.equal(requests.at(-1).input, `Check the build logs.\n\n${pr}`)
  finish()
  await delay(0)
  assert.ok(!button.disabled)
  assert.deepEqual(
    [...panel.querySelectorAll('article')].map((article) => article.textContent.trim()),
    ['Test failed', 'Saved review'],
  )
  click(panel.querySelector('.open'))
  assert.deepEqual(requests.at(-1), { kind: 'openSession', sessionId: 'diagnosis' })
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
        if (request.kind === 'listModels') {
          return {
            kind: request.kind,
            models: [
              { id: 'shared', provider: 'first', label: 'shared — First' },
              { id: 'shared', provider: 'second', label: 'shared — Second' },
            ],
          }
        }
        if (request.kind === 'getPromptSettings') return promptSettings({ review: '  Check tests.\nKeep this line.' })
        return request.kind === 'listSessions' ? history() : { kind: request.kind, sessionId: 'review' }
      },
    },
  }
  win.eval(await bundle('src/content/index.ts'))
  await delay(5)
  const [submit, toggle] = panels[0].querySelectorAll('.split button')
  assert.equal(panels[0].querySelector('.picker'), null)
  trustedClick(toggle)
  await delay(5)
  const picker = panels[0].querySelector('.picker')
  assert.ok(picker)
  const [model, effort, speed] = picker.querySelectorAll('select')
  assert.deepEqual(
    [...model.options].map((option) => option.textContent),
    ['Default', 'shared — First', 'shared — Second'],
  )
  assert.deepEqual(
    [...effort.options].map((option) => option.value),
    ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
  )
  assert.deepEqual(
    [...speed.options].map((option) => option.value),
    ['', 'normal', 'priority', 'ultrafast'],
  )
  model.selectedIndex = 2
  model.dispatchEvent(new win.Event('change'))
  speed.value = 'priority'
  speed.dispatchEvent(new win.Event('change'))
  trustedClick(submit)
  await delay(5)
  const last = requests.find(({ kind }) => kind === 'startSession')
  assert.equal(last.input, `  Check tests.\nKeep this line.\n\n${pr}`)
  assert.equal(last.seedUrl, pr)
  assert.deepEqual({ ...last.choice }, { model: 'shared', provider: 'second', effort: '', speed: 'priority' })
  assert.equal(panels[0].querySelector('.picker'), null)
  trustedClick(toggle)
  await delay(5)
  const resetModel = panels[0].querySelector('.picker select')
  assert.equal(resetModel.selectedIndex, 0)
  assert.equal(requests.filter(({ kind }) => kind === 'listModels').length, 1)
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
