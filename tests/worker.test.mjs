import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'

const pr = 'https://github.com/Automattic/harper/pull/5331'
const sender = {
  id: 'extension',
  frameId: 0,
  origin: 'https://github.com',
  documentLifecycle: 'active',
  url: `${pr}/files`,
  tab: { id: 9, pinned: false, windowId: 5 },
}
let currentTab
const store = {}
const memory = {}
const opened = []
let handler
let onAlarm
const alarms = new Map()
let config
function area(data) {
  return {
    get: async (key) => {
      const keys = Array.isArray(key) ? key : [key]
      return structuredClone(key == null ? data : Object.fromEntries(keys.map((k) => [k, data[k]])))
    },
    set: async (obj) => {
      Object.assign(data, structuredClone(obj))
    },
    clear: async () => {
      for (const key of Object.keys(data)) delete data[key]
    },
  }
}
const local = area(store)
globalThis.chrome = {
  runtime: {
    id: 'extension',
    onMessage: {
      addListener: (fn) => {
        handler = fn
      },
    },
    openOptionsPage: async () => {},
  },
  action: { onClicked: { addListener() {} } },
  alarms: {
    onAlarm: {
      addListener: (fn) => {
        onAlarm = fn
      },
    },
    create: async (name, opts) => {
      alarms.set(name, { name, ...opts })
    },
    clear: async (name) => alarms.delete(name),
  },
  storage: {
    local: {
      ...local,
      get: (key) => (key === 'config' ? { config: structuredClone(config) } : local.get(key)),
      setAccessLevel: async ({ accessLevel }) => assert.equal(accessLevel, 'TRUSTED_CONTEXTS'),
    },
    session: area(memory),
  },
  permissions: { contains: async () => true },
  tabs: {
    create: async (opts) => {
      opened.push(opts)
      return { id: 80, splitViewId: 2 }
    },
    get: async () => currentTab,
  },
}
test.beforeEach(async () => {
  await local.clear()
  await chrome.storage.session.clear()
  opened.length = 0
  alarms.clear()
  onAlarm = undefined
  config = {
    scope: 'A',
    api: 'https://api.example',
    web: 'https://chat.example',
    key: 'test-only',
    model: '',
    effort: '',
  }
})

async function serveHermes(t, respond) {
  const sessions = new Map()
  const server = createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/api/sessions') {
      let body = ''
      for await (const chunk of req) body += chunk
      const { id } = JSON.parse(body)
      const existing = sessions.get(id)
      if (existing) {
        res.writeHead(409).end(JSON.stringify({ error: { code: 'session_exists' } }))
      } else {
        const session = { id, archived: false }
        sessions.set(id, session)
        res.writeHead(201).end(JSON.stringify({ session }))
      }
    } else if (req.method === 'PATCH' && req.url.startsWith('/api/sessions/')) {
      const session = sessions.get(req.url.split('/').at(-1))
      let body = ''
      for await (const chunk of req) body += chunk
      assert.deepEqual(JSON.parse(body), { archived: true })
      session.archived = true
      res.end(JSON.stringify({ session }))
    } else {
      await respond(req, res)
    }
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  config.api = `http://127.0.0.1:${server.address().port}`
  return sessions
}

function message(request, override, currentUrl) {
  currentTab = { ...sender.tab, ...override.tab, url: currentUrl }
  return new Promise((resolve) => {
    const keep = handler(request, { ...sender, ...override }, (reply) => resolve(reply ?? null))
    if (!keep) resolve(null)
  })
}

const send = (action, override = {}, url = pr, currentUrl = override.url ?? sender.url) =>
  message({ action, pr: url }, override, currentUrl)

const batch = (action, prs) => message({ action, prs }, {}, 'https://github.com/Automattic/harper/pulls')

test('A worker restart resumes the same review, isolates other PRs and opens the stored session', async (t) => {
  const posts = []
  let polls = 0
  await serveHermes(t, (req, res) => {
    if (req.method === 'POST') {
      posts.push(req.headers['idempotency-key'])
      res.end(JSON.stringify({ run_id: 'run-a', status: 'queued' }))
    } else {
      polls++
      res.end(JSON.stringify({ run_id: 'run-a', session_id: 'sid-b', status: 'completed', output: 'fixture' }))
    }
  })
  await import('../src/background.ts?first')
  assert.equal(typeof handler, 'function')
  assert.equal((await send('status')).phase, 'idle')
  assert.equal(await send('review', {}, pr, `${pr}7`), null)
  assert.equal(await send('review', { frameId: 2 }), null)
  assert.equal(await send('review', { id: 'untrusted' }), null)
  assert.equal(posts.length, 0)
  const first = await Promise.all([send('review'), send('review')])
  assert.equal(posts.length, 1)
  assert.equal(first[0].phase, 'running')
  await import('../src/background.ts?reloaded')
  const complete = await send('status')
  assert.equal(complete.phase, 'complete')
  assert.equal(complete.text, 'fixture')
  assert.ok(Number.isFinite(complete.savedAt))
  assert.ok(!('session' in complete))
  assert.deepEqual(await send('status'), complete)
  assert.equal(polls, 1)
  assert.equal(posts.length, 1)
  await send('open')
  assert.equal(opened.length, 1)
  assert.equal(opened[0].url, 'https://chat.example/#/sid-b')
  assert.equal(opened[0].splitWithTabId, 9)
  assert.ok(!JSON.stringify(store).includes(config.key))
  config.scope = 'B'
  assert.equal((await send('status')).phase, 'idle')
  config.scope = 'A'
  assert.equal((await send('again')).phase, 'running')
  assert.equal(posts.length, 2)
  assert.notEqual(posts[0], posts[1])
})

test('A browser restart restores a completed review and the original session without contacting Hermes', async (t) => {
  const requests = []
  await serveHermes(t, (req, res) => {
    requests.push(`${req.method} ${req.url}`)
    res.end(
      JSON.stringify(
        req.method === 'POST'
          ? { run_id: 'job' }
          : { status: 'completed', run_id: 'job', session_id: 'chat-id', output: 'Saved result' },
      ),
    )
  })
  await import('../src/background.ts?save')
  assert.equal((await send('review')).phase, 'running')
  const review = await send('status')
  assert.equal(review.text, 'Saved result')
  await chrome.storage.session.clear()
  await import('../src/background.ts?restore')
  assert.deepEqual(await send('status', { url: `${pr}7` }, pr, `${pr}/checks?job=123`), review)
  assert.deepEqual(await send('status', { url: `${pr.toLowerCase()}/commits` }, pr.toLowerCase()), review)
  assert.equal((await send('status', { url: `${pr}7` }, `${pr}7`)).phase, 'idle')
  assert.equal((await send('open')).phase, 'complete')
  assert.equal(opened[0].url, 'https://chat.example/#/chat-id')
  assert.deepEqual(requests, ['POST /v1/runs', 'GET /v1/runs/job'])
})

test('A closed PR finishes in the background and keeps its response across browser restarts', async (t) => {
  const requests = []
  await serveHermes(t, (req, res) => {
    requests.push(`${req.method} ${req.url}`)
    res.end(
      JSON.stringify(
        req.method === 'POST'
          ? { run_id: 'pending' }
          : { status: 'completed', run_id: 'pending', output: 'Finished while away', session_id: 'same-chat' },
      ),
    )
  })
  await import('../src/background.ts?starting')
  assert.equal((await send('review')).phase, 'running')
  const [alarm] = alarms.values()
  assert.ok(alarm?.persistAcrossSessions)
  await chrome.storage.session.clear()
  await import('../src/background.ts?no-tabs')
  await onAlarm(alarm)
  assert.deepEqual(requests, ['POST /v1/runs', 'GET /v1/runs/pending'])
  assert.equal(alarms.size, 0)
  await chrome.storage.session.clear()
  await import('../src/background.ts?revisit')
  await onAlarm(alarm) // A queued tick cannot run another request.
  const restored = await send('status')
  assert.equal(restored.text, 'Finished while away')
  await send('open')
  assert.equal(opened[0].url, 'https://chat.example/#/same-chat')
  assert.equal(requests.length, 2)
})

test('A batch accepts at most 25 PRs from the current repository and queues each PR once', async () => {
  await import('../src/background.ts?batch-limit')
  const prs = Array.from({ length: 25 }, (_, i) => pr + i)
  assert.equal(await batch('batch-start', [...prs, pr]), null)
  assert.equal(await batch('batch-start', [pr, pr.replace('harper', 'other')]), null)
  assert.deepEqual(await batch('batch-status', [pr]), { states: { [pr]: 'idle' } })
  assert.equal(alarms.size, 0)
  assert.equal((await batch('batch-start', [pr, pr.toLowerCase()])).queued, 1)
  assert.equal((await batch('batch-start', prs)).queued, 25)
  assert.equal((await batch('batch-start', prs)).queued, 0)
  assert.equal(alarms.size, 26)
})

test('A queued review keeps its original prompt and model settings after the list closes', async (t) => {
  const requests = []
  const sessions = await serveHermes(t, async (req, res) => {
    if (req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      requests.push(JSON.parse(body))
      res.end(JSON.stringify({ run_id: 'run' }))
    } else {
      res.end(JSON.stringify({ status: 'completed', session_id: 'chat', output: 'Ready' }))
    }
  })
  await import('../src/background.ts?batch')
  config = { ...config, prompt: 'Check tests.', model: 'original', effort: 'low', speed: 'priority' }
  assert.deepEqual(await batch('batch-start', [pr]), { queued: 1, states: { [pr]: 'queued' } })
  assert.equal((await send('status')).message, 'Queued for review.')
  assert.equal(requests.length, 0)
  assert.ok(!JSON.stringify(store).includes(config.key))
  config = { ...config, prompt: 'New prompt', model: 'changed', effort: 'high', speed: 'normal' }
  await import('../src/background.ts?resume-batch')
  const alarm = alarms.get(pr.toLowerCase())
  assert.ok(alarm.persistAcrossSessions)
  await onAlarm(alarm)
  assert.deepEqual(await batch('batch-start', [pr]), { queued: 0, states: { [pr]: 'running' } })
  await onAlarm(alarm)
  assert.deepEqual(await batch('batch-start', [pr]), { queued: 0, states: { [pr]: 'complete' } })
  assert.equal((await send('status')).text, 'Ready')
  assert.equal(sessions.get(requests[0].session_id)?.archived, true)
  assert.deepEqual(
    requests.map(({ session_id, ...body }) => body),
    [
      {
        input: `Check tests.\n\n${pr}`,
        model: 'original',
        model_options: { reasoning: { effort: 'low' }, service_tier: 'priority' },
      },
    ],
  )
})

test('A stale button in a second tab returns the saved review unless Review again was selected', async (t) => {
  let starts = 0
  await serveHermes(t, (_req, res) => {
    starts++
    res.end(JSON.stringify({ run_id: 'new-run' }))
  })
  await import('../src/background.ts?stale')
  assert.equal((await send('status')).phase, 'idle')
  store[`A:${pr.toLowerCase()}`] = { phase: 'complete', text: 'From another tab', session: 'keep' }
  assert.equal((await send('review')).text, 'From another tab')
  assert.equal(starts, 0)
  assert.equal((await send('again')).phase, 'running')
  assert.equal(starts, 1)
})

test('An interrupted cleanup cannot leave a timer polling an already saved review', async () => {
  await import('../src/background.ts?obsolete')
  const name = pr.toLowerCase()
  const stored = { phase: 'complete', session: 'existing', text: 'done', savedAt: Date.now() }
  store[`A:${name}`] = stored
  alarms.set(name, { name })
  await onAlarm({ name })
  assert.equal(alarms.size, 0)
  assert.equal((await send('status')).text, 'done')
})

test('A lost admission reuses its key, and a lost poll never resubmits the review', async (t) => {
  const keys = []
  const bodies = []
  let polls = 0
  const sessions = await serveHermes(t, async (req, res) => {
    if (req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      bodies.push(JSON.parse(body))
      keys.push(req.headers['idempotency-key'])
      if (keys.length === 1) return res.destroy()
      res.end(JSON.stringify({ run_id: 'recovered', status: 'queued', replayed: true }))
    } else {
      polls++
      if (polls === 1) return res.destroy()
      res.end(JSON.stringify({ run_id: 'recovered', session_id: 'chat', status: 'completed', output: 'ok' }))
    }
  })
  await import('../src/background.ts?lost')
  assert.equal((await send('review')).phase, 'retry')
  assert.equal((await send('status')).phase, 'retry')
  assert.equal(keys.length, 1)
  assert.equal(sessions.get(bodies[0].session_id)?.archived, true)
  sessions.get(bodies[0].session_id).archived = false
  await import('../src/background.ts?retryLost')
  assert.equal((await send('review')).phase, 'running')
  assert.equal(keys[0], keys[1])
  assert.deepEqual(bodies[0], bodies[1])
  assert.equal(sessions.size, 1)
  assert.equal(sessions.get(bodies[0].session_id)?.archived, false)
  assert.equal((await send('status')).phase, 'retry')
  assert.equal((await send('review')).phase, 'running')
  assert.equal((await send('status')).phase, 'complete')
  assert.equal(keys.length, 2)
  assert.equal(polls, 2)
})

test('Triage verifies the repository and restores its run without another submission', async (t) => {
  const triage = 'https://github.com/automattic/harper/pulls'
  const url = 'https://github.com/Automattic/harper/pulls?q=is%3Aclosed&page=2'
  const sendTriage = (action, currentUrl = url) => message({ action, triage }, {}, currentUrl)
  const posts = []
  config.prompt = 'Review only.'
  config.triagePrompt = 'Sort by urgency.'
  const sessions = await serveHermes(t, async (req, res) => {
    if (req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      posts.push(JSON.parse(body))
      res.end(JSON.stringify({ run_id: 'triage-job' }))
    } else {
      assert.equal(req.url, '/v1/runs/triage-job')
      res.end(JSON.stringify({ status: 'completed', session_id: 'triage-chat', output: 'Triage ready' }))
    }
  })
  await import('../src/background.ts?triage')
  assert.equal(await sendTriage('review', pr), null)
  assert.equal(await sendTriage('review', 'https://github.com/another/repo/pulls'), null)
  assert.equal((await sendTriage('review')).phase, 'running')
  assert.equal((await sendTriage('review')).phase, 'running')
  await import('../src/background.ts?triageRestart')
  await onAlarm(alarms.get(triage))
  assert.ok(!alarms.has(triage))
  assert.equal((await sendTriage('review')).text, 'Triage ready')
  assert.equal((await send('status')).phase, 'idle')
  assert.equal((await sendTriage('open')).phase, 'complete')
  assert.equal(opened[0].url, 'https://chat.example/#/triage-chat')
  assert.equal(posts.length, 1)
  assert.equal(posts[0].input, `Sort by urgency.\n\n${triage}`)
  assert.equal(sessions.get(posts[0].session_id)?.archived, true)
  config.triagePrompt = undefined
  assert.equal((await sendTriage('again')).phase, 'running')
  assert.equal(posts[1].input, `Triage all open PRs in the repository linked below.\n\n${triage}`)
  assert.notEqual(posts[0].session_id, posts[1].session_id)
  assert.equal(sessions.get(posts[1].session_id)?.archived, true)
})

test('An Actions diagnosis uses its exact prompt and keeps a separate result and session', async (t) => {
  const posts = []
  const diagnose = (action, url = `${pr}/checks`) => message({ action, pr, kind: 'diagnosis' }, {}, url)
  const sessions = await serveHermes(t, async (req, res) => {
    if (req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      posts.push(JSON.parse(body))
      res.end(JSON.stringify({ run_id: 'diagnosis-run' }))
    } else {
      assert.equal(req.url, '/v1/runs/diagnosis-run')
      res.end(JSON.stringify({ status: 'completed', session_id: 'diagnosis-chat', output: 'Build failed' }))
    }
  })
  await import('../src/background.ts?diagnosis')
  config.prompt = 'Custom review prompt'
  const review = { phase: 'complete', text: 'Saved review', session: 'review-chat', savedAt: 1 }
  store[`A:${pr.toLowerCase()}`] = review
  const triage = 'https://github.com/automattic/harper/pulls'
  assert.equal(await message({ action: 'review', triage, kind: 'diagnosis' }, {}, triage), null)
  assert.equal(await diagnose('review', `${pr}1/checks`), null)
  assert.equal((await diagnose('status')).phase, 'idle')
  assert.equal(posts.length, 0)
  const first = await Promise.all([diagnose('review'), diagnose('review')])
  assert.ok(first.every(({ phase }) => phase === 'running'))
  assert.equal(posts.length, 1)
  assert.equal(
    posts[0].input,
    `Diagnose the GH Actions run on the PR linked below. If a problem is discovered, offer to fix it. Describe your plan for doing so.\n\n${pr}`,
  )
  assert.equal(sessions.get(posts[0].session_id)?.archived, true)
  const [alarm] = alarms.values()
  assert.notEqual(alarm.name, pr.toLowerCase())
  await import('../src/background.ts?restoreDiagnosis')
  await onAlarm(alarm)
  assert.equal(alarms.size, 0)
  assert.equal((await diagnose('status')).text, 'Build failed')
  assert.equal((await send('status')).text, review.text)
  await diagnose('open')
  await send('open')
  assert.deepEqual(
    opened.map(({ url }) => url),
    ['https://chat.example/#/diagnosis-chat', 'https://chat.example/#/review-chat'],
  )
  assert.equal(posts.length, 1)
})

test('An old submission retries with its saved key and without changing its request body', async (t) => {
  const calls = []
  const sessions = await serveHermes(t, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    calls.push([req.url, req.headers['idempotency-key'], JSON.parse(body)])
    res.end(JSON.stringify({ run_id: 'old-run', replayed: true }))
  })
  await import('../src/background.ts?legacySubmission')
  store[`A:${pr.toLowerCase()}`] = {
    phase: 'submitting',
    pr,
    key: 'old-key',
    options: { prompt: 'Saved prompt', model: '', effort: '' },
  }
  assert.equal((await send('review')).phase, 'running')
  assert.deepEqual(calls, [['/v1/runs', 'old-key', { input: `Saved prompt\n\n${pr}` }]])
  assert.equal(sessions.size, 0)
})

test('Local Hermes opens the session directly without an existing Web UI tab', async () => {
  await import('../src/background.ts?local')
  config.web = 'http://127.0.0.1:9120'
  config.api = 'http://127.0.0.1:8642'
  store[`A:${pr.toLowerCase()}`] = { phase: 'complete', session: 'stored-review', text: 'ok' }
  assert.equal((await send('open')).phase, 'complete')
  assert.deepEqual(opened, [
    { url: `${config.web}/#/stored-review`, splitWithTabId: 9, windowId: 5, pinned: false, active: true },
  ])
})

test('A review choice overrides the saved model, effort and speed for one review only', async (t) => {
  const bodies = []
  await serveHermes(t, async (req, res) => {
    if (req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      bodies.push(JSON.parse(body))
      res.end(JSON.stringify({ run_id: 'choice-run' }))
    } else {
      res.end(JSON.stringify({ status: 'completed', run_id: 'choice-run', session_id: 'chat', output: 'Done' }))
    }
  })
  await import('../src/background.ts?choice')
  config = { ...config, model: 'default-model', effort: 'low' }
  const choice = { model: 'picked', effort: 'high', speed: 'priority' }
  assert.equal((await message({ action: 'review', pr, choice }, {}, pr)).phase, 'running')
  const { session_id: firstSession, ...firstBody } = bodies[0]
  assert.match(firstSession, /^review-/)
  assert.deepEqual(firstBody, {
    input: `Review this PR for simplicity and verifiability.\n\n${pr}`,
    model: 'picked',
    model_options: { reasoning: { effort: 'high' }, service_tier: 'priority' },
  })
  assert.equal((await message({ action: 'status', pr }, {}, pr)).phase, 'complete')
  assert.equal((await message({ action: 'again', pr }, {}, pr)).phase, 'running')
  assert.equal(bodies[1].model, 'default-model')
  assert.equal(bodies[1].model_options.reasoning.effort, 'low')
})

test('Model discovery lists IDs and falls back to an empty list when Hermes is unavailable', async (t) => {
  const paths = []
  let available = true
  await serveHermes(t, (req, res) => {
    paths.push(req.url)
    if (!available) return res.writeHead(503).end()
    res.end(JSON.stringify({ data: [{ id: 'beta' }, { id: 'alpha' }] }))
  })
  await import('../src/background.ts?models')
  assert.deepEqual(await send('models'), { models: ['alpha', 'beta'] })
  available = false
  assert.deepEqual(await send('models'), { models: [] })
  config = undefined
  assert.deepEqual(await send('models'), { models: [] })
  assert.deepEqual(paths, ['/v1/models', '/v1/models'])
})

test('A batch choice queues every PR with the same model, effort and speed', async (t) => {
  const bodies = []
  await serveHermes(t, async (req, res) => {
    if (req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      bodies.push(JSON.parse(body))
      res.end(JSON.stringify({ run_id: 'batch-choice-run' }))
    } else {
      res.end(JSON.stringify({ status: 'completed', session_id: 'chat', output: 'Done' }))
    }
  })
  await import('../src/background.ts?batch-choice')
  const choice = { model: 'picked', effort: 'high', speed: 'priority' }
  const prs = [pr, `${pr}1`]
  assert.equal(
    (await message({ action: 'batch-start', prs, choice }, {}, 'https://github.com/Automattic/harper/pulls')).queued,
    2,
  )
  for (const alarm of alarms.values()) await onAlarm(alarm)
  assert.equal(bodies.length, 2)
  assert.ok(
    bodies.every(
      (body) =>
        body.model === 'picked' &&
        body.model_options.reasoning.effort === 'high' &&
        body.model_options.service_tier === 'priority',
    ),
  )
})
