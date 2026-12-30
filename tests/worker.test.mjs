import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { beforeEach, test, vi } from 'vitest'

const pr = 'https://github.com/Automattic/harper/pull/5331'
const seed = pr.toLowerCase()
const triage = 'https://github.com/automattic/harper/pulls'
const sender = {
  id: 'extension',
  frameId: 0,
  origin: 'https://github.com',
  documentLifecycle: 'active',
  tab: { id: 9, pinned: false, windowId: 5 },
}
let currentTab
let handler
let onAlarm
let config
const store = {}
const opened = []
const alarms = new Map()

globalThis.chrome = {
  runtime: {
    id: 'extension',
    onMessage: { addListener: (fn) => (handler = fn) },
    openOptionsPage: async () => {},
  },
  action: { onClicked: { addListener() {} } },
  alarms: {
    onAlarm: { addListener: (fn) => (onAlarm = fn) },
    create: async (name, opts) => alarms.set(name, { name, ...opts }),
    get: async (name) => alarms.get(name),
    clear: async (name) => alarms.delete(name),
  },
  storage: {
    local: {
      get: async (key) => {
        const data = { ...store, config }
        const keys = Array.isArray(key) ? key : [key]
        return structuredClone(key == null ? data : Object.fromEntries(keys.map((k) => [k, data[k]])))
      },
      set: async (obj) => Object.assign(store, structuredClone(obj)),
      remove: async (keys) => {
        for (const key of [keys].flat()) delete store[key]
      },
      setAccessLevel: async ({ accessLevel }) => assert.equal(accessLevel, 'TRUSTED_CONTEXTS'),
    },
  },
  permissions: { contains: async () => true },
  tabs: { create: async (opts) => opened.push(opts), get: async () => currentTab },
}

beforeEach(() => {
  for (const key of Object.keys(store)) delete store[key]
  opened.length = 0
  alarms.clear()
  config = {
    scope: 'A',
    api: 'https://api.example',
    web: 'https://chat.example',
    key: 'test-only',
    model: '',
    effort: '',
  }
})

function reloadWorker() {
  vi.resetModules()
  return import('../src/background/index.ts')
}
const json = (res, value) => res.end(JSON.stringify(value))
async function body(req) {
  let data = ''
  for await (const chunk of req) data += chunk
  return JSON.parse(data)
}

async function serveHermes(t, respond = (_req, res) => res.writeHead(404).end(), startedAt) {
  const sessions = new Map()
  const transcripts = new Map()
  const posts = []
  const requests = []
  const server = createServer(async (req, res) => {
    requests.push(`${req.method} ${req.url}`)
    if (req.method === 'POST' && req.url === '/api/sessions') {
      const { id } = await body(req)
      if (sessions.has(id)) return json(res.writeHead(409), { error: { code: 'session_exists' } })
      const session = { id, archived: false, started_at: startedAt }
      sessions.set(id, session)
      return json(res.writeHead(201), { session })
    }
    const [, id, suffix] = /^\/api\/sessions\/([^/]+)(\/messages)?$/.exec(req.url) ?? []
    if (req.method === 'PATCH' && id) {
      const session = sessions.get(id)
      assert.deepEqual(await body(req), { archived: true })
      session.archived = true
      return json(res, { session })
    }
    if (req.method === 'GET' && suffix) return json(res, { data: transcripts.get(id) ?? [] })
    if (req.method === 'GET' && id) {
      const session = sessions.get(id)
      return session ? json(res, { session }) : res.writeHead(404).end()
    }
    if (req.method === 'POST' && req.url === '/v1/runs') {
      posts.push({ key: req.headers['idempotency-key'], body: await body(req) })
    }
    await respond(req, res, posts)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.onTestFinished(() => new Promise((resolve) => server.close(resolve)))
  config.api = `http://127.0.0.1:${server.address().port}`
  return { sessions, transcripts, posts, requests }
}

function message(request, url = `${pr}/files`, override = {}) {
  currentTab = { ...sender.tab, ...override.tab, url }
  return new Promise((resolve) => {
    if (!handler(request, { ...sender, ...override }, (reply) => resolve(reply ?? null))) resolve(null)
  })
}

const start = (seedUrl = seed, input = 'Review fixture', url, choice) =>
  message({ kind: 'startSession', seedUrl, input, choice }, url)
const list = (seedUrl = seed, url) => message({ kind: 'listSessions', seedUrl }, url)
const open = (sessionId, url) => message({ kind: 'openSession', sessionId }, url)
const batch = (kind, seedUrls, choice, prompt = 'Review fixture') =>
  message(
    kind === 'startBatch'
      ? { kind, items: seedUrls.map((seedUrl) => ({ seedUrl, input: `${prompt}\n\n${seedUrl}` })), choice }
      : { kind, seedUrls },
    triage,
  )
const tick = () => onAlarm(alarms.values().next().value)
const answer = (content) => [
  { role: 'user', content: 'Prompt' },
  { role: 'assistant', content },
]
const completed = (id, output) => ({ status: 'completed', session_id: id, output })

test('The worker rejects malformed requests, untrusted senders and targets outside the current tab', async (t) => {
  const { requests } = await serveHermes(t)
  await reloadWorker()
  assert.equal(await message({ kind: 'startSession', seedUrl: seed, input: '  ' }), null)
  assert.equal(await message({ kind: 'startSession', seedUrl: 123, input: 'Review' }), null)
  assert.equal(await message({ kind: 'startBatch', items: [{ seedUrl: pr, input: 123 }] }, triage), null)
  assert.equal(await message({ kind: 'listSessions', seedUrl: seed }, pr, { frameId: 2 }), null)
  assert.equal(await message({ kind: 'listSessions', seedUrl: seed }, pr, { id: 'untrusted' }), null)
  assert.equal(await start(seed, 'Review', `${pr}7`), null)
  assert.equal(await start(triage, 'Triage', pr), null)
  assert.equal(await start(triage, 'Triage', 'https://github.com/another/repo/pulls'), null)
  assert.deepEqual(requests, [])
})

test('A worker restart resumes an accepted run and clears its pointer only after the answer reaches the session', async (t) => {
  let status = { status: 'waiting_for_approval' }
  const { transcripts, posts, sessions, requests } = await serveHermes(t, (req, res) => {
    if (req.method === 'POST') return json(res, { run_id: 'run-a' })
    assert.equal(req.url, '/v1/runs/run-a')
    return json(res, status)
  })
  await reloadWorker()
  const { sessionId: id } = await start()
  assert.deepEqual(store, { [id]: { seedUrl: seed, runId: 'run-a' } })
  assert.equal(sessions.get(id).archived, true)
  assert.equal(posts[0].body.session_id, id)
  assert.ok(alarms.get(`session:${id}`).persistAcrossSessions)
  await reloadWorker()
  assert.match((await list()).sessions[0].message, /Waiting for approval/)
  status = completed(id, 'Saved result')
  assert.equal((await list()).sessions[0].text, 'Saved result')
  assert.equal(store[id].runId, 'run-a')
  transcripts.set(id, answer('Saved result'))
  await tick()
  assert.deepEqual(store[id], { seedUrl: seed, runId: null })
  assert.equal(alarms.size, 0)
  const runPolls = requests.filter((request) => request === 'GET /v1/runs/run-a').length
  await reloadWorker()
  assert.deepEqual((await list(seed, `${pr}/checks?job=123`)).sessions, [
    { id, phase: 'complete', text: 'Saved result' },
  ])
  assert.deepEqual((await list(`${seed}7`, `${pr}7`)).sessions, [])
  assert.equal(requests.filter((request) => request === 'GET /v1/runs/run-a').length, runPolls)
  assert.equal(posts.length, 1)
  assert.equal(await open(id, `${pr}7`), null)
  assert.deepEqual(await open(id), { kind: 'openSession' })
  assert.equal(opened[0].url, `https://chat.example/#/${id}`)
  assert.equal(opened[0].splitWithTabId, 9)
})

test('A lost admission is not replayed and a new request gets a new run', async (t) => {
  const { posts } = await serveHermes(t, (req, res, attempts) => {
    if (req.method !== 'POST') return json(res, { status: 'running' })
    return attempts.length === 1 ? res.destroy() : json(res, { run_id: 'new-run' })
  })
  await reloadWorker()
  const { sessionId } = await start()
  assert.ok(!JSON.stringify(store).includes(config.key))
  assert.equal(alarms.size, 0)
  await reloadWorker()
  await onAlarm({ name: `session:${sessionId}` })
  const [view] = (await list()).sessions
  assert.equal(view.phase, 'unconfirmed')
  assert.match(view.message, /Submission could not be confirmed/)
  assert.equal((await batch('getBatchStatus', [pr])).states[pr], 'unconfirmed')
  assert.equal(posts.length, 1)
  const next = await start()
  assert.notEqual(next.sessionId, sessionId)
  assert.notEqual(posts[0].key, posts[1].key)
  assert.equal(posts.length, 2)
})

test('A lost poll does not start another run', async (t) => {
  let polls = 0
  const { posts } = await serveHermes(t, (req, res) => {
    if (req.method === 'POST') return json(res, { run_id: 'known-run' })
    return ++polls === 1 ? res.destroy() : json(res, { status: 'running' })
  })
  await reloadWorker()
  await start()
  assert.match((await list()).sessions[0].message, /Cannot reach Hermes/)
  await tick()
  assert.equal((await list()).sessions[0].phase, 'running')
  assert.equal(posts.length, 1)
})

test('Review and diagnosis use the same lifecycle and preserve both sessions', async (t) => {
  const { posts, transcripts, sessions } = await serveHermes(t, (req, res, attempts) => {
    if (req.method === 'POST') return json(res, { run_id: `run-${attempts.length}` })
    const i = Number(req.url.at(-1)) - 1
    return json(res, completed(attempts[i].body.session_id, `Result ${i + 1}`))
  })
  await reloadWorker()
  config.prompt = 'Do not use the saved prompt'
  config.effort = 'low'
  const reviewInput = `  Check accuracy.\n\n${pr}`
  const diagnosisInput = `Check the build.\n\n${pr}`
  const { sessionId: review } = await start(seed, reviewInput, pr, {
    model: 'picked',
    provider: 'second',
    effort: 'high',
    speed: 'priority',
  })
  const { sessionId: diagnosis } = await start(seed, diagnosisInput, `${pr}/checks`)
  assert.notEqual(review, diagnosis)
  assert.deepEqual(posts[0].body, {
    session_id: review,
    input: reviewInput,
    model: 'picked',
    provider: 'second',
    model_options: { reasoning: { effort: 'high' }, service_tier: 'priority' },
  })
  assert.deepEqual(posts[1].body, {
    session_id: diagnosis,
    input: diagnosisInput,
    model_options: { reasoning: { effort: 'low' } },
  })
  assert.ok([...sessions.values()].every(({ archived }) => archived))
  transcripts.set(review, answer('Result 1'))
  transcripts.set(diagnosis, answer('Result 2'))
  const views = (await list()).sessions
  assert.deepEqual(
    views.map(({ id, text }) => [id, text]),
    [
      [diagnosis, 'Result 2'],
      [review, 'Result 1'],
    ],
  )
  assert.deepEqual(store, { [review]: { seedUrl: seed, runId: null }, [diagnosis]: { seedUrl: seed, runId: null } })
})

test('Prompt settings return only task prompts to a trusted sender', async () => {
  config.prompt = 'Review'
  config.diagnosisPrompt = 'Diagnose'
  config.triagePrompt = 'Triage'
  await reloadWorker()
  const request = { kind: 'getPromptSettings' }
  assert.deepEqual(await message(request), {
    kind: request.kind,
    prompts: { review: 'Review', diagnosis: 'Diagnose', triage: 'Triage' },
  })
  assert.equal(await message(request, pr, { frameId: 2 }), null)
})

test('Triage forwards its input and matches filtered PR lists', async (t) => {
  const { posts } = await serveHermes(t, (_req, res) => json(res, { run_id: 'triage-run', status: 'running' }))
  await reloadWorker()
  const url = `${triage}?q=is%3Aclosed&page=2`
  const input = `Sort by urgency.\n\n${triage}`
  const { sessionId } = await start(triage, input, url)
  assert.equal(posts[0].body.input, input)
  assert.deepEqual(
    (await list(triage, url)).sessions.map(({ id }) => id),
    [sessionId],
  )
  assert.deepEqual((await list()).sessions, [])
})

test('Session start times come from Hermes and a triage keeps its original answer', async (t) => {
  const startedAt = 1_700_000_000.25
  const { sessions, transcripts, requests } = await serveHermes(
    t,
    (_req, res) => json(res, { status: 'running', run_id: 'triage-run' }),
    startedAt,
  )
  await reloadWorker()
  const { sessionId } = await start(triage, 'Triage', triage)
  store.older = { seedUrl: triage, runId: null }
  store.undated = { seedUrl: triage, runId: null }
  sessions.set('older', { id: 'older', started_at: startedAt - 150 })
  transcripts.set('older', [...answer('Original triage'), ...answer('Follow-up')])
  transcripts.set('undated', answer('Undated triage'))
  const views = Object.fromEntries((await list(triage, triage)).sessions.map((view) => [view.id, view]))
  assert.equal(views[sessionId].startedAt, startedAt * 1000)
  assert.equal(views.older.startedAt, (startedAt - 150) * 1000)
  assert.equal(views.older.text, 'Original triage')
  assert.equal(views.undated.startedAt, undefined)
  await reloadWorker()
  await list(triage, triage)
  assert.ok(!requests.includes(`GET /api/sessions/${sessionId}`))
  assert.equal(requests.filter((request) => request === 'GET /api/sessions/older').length, 1)
})

test('Triage opens its session in a normal tab and only opens unique GitHub PRs in the background', async () => {
  await reloadWorker()
  store.earlier = { seedUrl: triage, runId: null }
  assert.equal(await open('earlier', pr), null)
  assert.deepEqual(await open('earlier', triage), { kind: 'openSession' })
  const request = {
    kind: 'openTriagePullRequests',
    urls: [`${pr}/files`, seed, 'https://example.com/a/b/pull/1', 'https://github.com/a/b/issues/1', `${seed}2`],
  }
  assert.equal(await message(request, pr), null)
  assert.deepEqual(await message(request, triage), { kind: request.kind })
  assert.deepEqual(opened, [
    { url: 'https://chat.example/#/earlier', windowId: 5, active: true },
    { url: seed, windowId: 5, active: false },
    { url: `${seed}2`, windowId: 5, active: false },
  ])
})

test('Batch validates the repository and limit, then submits each unique PR and skips active runs', async (t) => {
  const { posts } = await serveHermes(t, (req, res, attempts) =>
    json(res, req.method === 'POST' ? { run_id: `job-${attempts.length}` } : { status: 'running' }),
  )
  await reloadWorker()
  const prs = Array.from({ length: 25 }, (_, i) => pr + i)
  assert.equal(await batch('startBatch', [...prs, pr]), null)
  assert.equal(await batch('startBatch', [pr, pr.replace('harper', 'other')]), null)
  assert.deepEqual((await batch('getBatchStatus', [pr])).states, { [pr]: 'idle' })
  assert.equal((await batch('startBatch', [pr, seed])).accepted, 1)
  assert.equal((await batch('startBatch', prs)).accepted, 25)
  assert.equal((await batch('startBatch', prs)).skipped, 25)
  assert.equal(posts.length, 26)
  assert.equal(alarms.size, 26)
})

test('A batch submits the selected options and can review the PR again after completion', async (t) => {
  let running = true
  const { posts, transcripts } = await serveHermes(t, (req, res, attempts) => {
    if (req.method === 'POST') return json(res, { run_id: `job-${attempts.length}` })
    return json(res, running ? { status: 'running' } : completed(attempts[0].body.session_id, 'Ready'))
  })
  await reloadWorker()
  const choice = { model: 'original', provider: 'custom:local', effort: 'low', speed: 'priority' }
  assert.equal((await batch('startBatch', [pr], choice, 'Check tests.')).accepted, 1)
  assert.equal(posts.length, 1)
  await reloadWorker()
  assert.equal((await list()).sessions[0].phase, 'running')
  const { session_id: id, ...input } = posts[0].body
  assert.deepEqual(input, {
    input: `Check tests.\n\n${pr}`,
    model: 'original',
    provider: 'custom:local',
    model_options: { reasoning: { effort: 'low' }, service_tier: 'priority' },
  })
  assert.equal((await batch('startBatch', [pr])).skipped, 1)
  running = false
  transcripts.set(id, answer('Ready'))
  await tick()
  assert.equal((await batch('getBatchStatus', [pr])).states[pr], 'complete')
  running = true
  assert.equal((await batch('startBatch', [pr])).accepted, 1)
  assert.deepEqual(
    (await list()).sessions.map(({ phase }) => phase),
    ['running', 'complete'],
  )
})

test('Completed and running legacy records migrate without retaining result text', async (t) => {
  let status = { status: 'running' }
  const { transcripts } = await serveHermes(t, (_req, res) => json(res, status))
  await reloadWorker()
  store[`A:${seed}`] = { phase: 'complete', session: 'old', text: 'Do not cache' }
  store[`A:diagnosis:${seed}`] = { phase: 'running', runId: 'legacy-run' }
  alarms.set(`diagnosis:${seed}`, { name: `diagnosis:${seed}` })
  transcripts.set('old', answer('From Hermes'))
  assert.deepEqual(await list(), {
    kind: 'listSessions',
    legacyActive: true,
    sessions: [{ id: 'old', phase: 'complete', text: 'From Hermes' }],
  })
  assert.deepEqual(store.old, { seedUrl: seed, runId: null })
  assert.ok(!Object.hasOwn(store, `A:${seed}`))
  status = completed('legacy-diagnosis', 'Finished')
  transcripts.set('legacy-diagnosis', answer('Finished'))
  await tick()
  assert.deepEqual(store, { old: { seedUrl: seed, runId: null }, 'legacy-diagnosis': { seedUrl: seed, runId: null } })
  assert.equal(alarms.size, 0)
  assert.equal((await list()).sessions.length, 2)
})

test('Legacy queued and uncertain submissions never start from status checks or alarms', async (t) => {
  const { requests } = await serveHermes(t)
  await reloadWorker()
  const queued = `${seed}2`
  const diagnosis = `diagnosis:${seed}`
  store[`A:${seed}`] = { phase: 'submitting', key: 'no-session-id' }
  store[`A:${diagnosis}`] = { phase: 'submitting', key: 'with-session-id', sessionId: 'review-old' }
  store[`A:${queued}`] = { phase: 'queued', key: 'old-queue' }
  for (const name of [seed, diagnosis, queued]) alarms.set(name, { name })
  await tick()
  assert.equal((await batch('getBatchStatus', [queued])).states[queued], 'notSubmitted')
  await reloadWorker()
  const { sessions, legacyActive } = await list()
  assert.equal(legacyActive, undefined)
  assert.deepEqual(
    sessions.map(({ phase }) => phase),
    ['unconfirmed', 'unconfirmed'],
  )
  assert.ok(sessions.every(({ message }) => message.includes('Submission could not be confirmed')))
  assert.match((await list(queued, queued)).sessions[0].message, /Not submitted/)
  assert.equal(alarms.size, 0)
  assert.deepEqual(requests, [])
})

test('An old batch item with a saved prompt is retired without submission', async (t) => {
  const { requests } = await serveHermes(t)
  store['pending:old-batch'] = { scope: config.scope, url: pr, queued: true, input: 'Old prompt', key: 'old' }
  alarms.set('session:old-batch', { name: 'session:old-batch' })
  await reloadWorker()
  await tick()
  assert.equal((await list()).sessions[0].phase, 'notSubmitted')
  assert.deepEqual(store['pending:old-batch'], { scope: config.scope, url: pr, notSubmitted: true })
  assert.deepEqual(requests, [])
  assert.equal(alarms.size, 0)
})

test('A batch reports acceptance, rejection and lost responses without replaying any submission', async (t) => {
  const urls = [pr, `${pr}2`, `${pr}3`]
  const { posts } = await serveHermes(t, (req, res, attempts) => {
    if (req.method !== 'POST') return json(res, { status: 'running' })
    if (attempts.length === 1) return json(res, { run_id: 'accepted-run' })
    if (attempts.length === 2) return json(res.writeHead(429), {})
    return res.destroy()
  })
  await reloadWorker()
  assert.deepEqual(await batch('startBatch', urls), {
    kind: 'startBatch',
    accepted: 1,
    failed: 1,
    unconfirmed: 1,
    skipped: 0,
  })
  assert.deepEqual(
    posts.map(({ body }) => body.input.split('\n').at(-1)),
    urls,
  )
  assert.deepEqual([...alarms.keys()], [`session:${posts[0].body.session_id}`])
  await reloadWorker()
  await Promise.all(posts.map(({ body }) => onAlarm({ name: `session:${body.session_id}` })))
  assert.equal(posts.length, 3)
  assert.deepEqual((await batch('getBatchStatus', urls)).states, {
    [urls[0]]: 'running',
    [urls[1]]: 'failed',
    [urls[2]]: 'unconfirmed',
  })
})

test('Local Hermes opens the saved session directly in Split View', async () => {
  await reloadWorker()
  config.web = 'http://127.0.0.1:9120'
  store['stored-review'] = { seedUrl: seed, runId: null }
  assert.deepEqual(await open('stored-review'), { kind: 'openSession' })
  assert.deepEqual(opened, [
    { url: `${config.web}/#/stored-review`, splitWithTabId: 9, windowId: 5, pinned: false, active: true },
  ])
})

test('Model discovery distinguishes empty catalogs, unsupported servers, and request failures', async (t) => {
  let status = 200
  let providers = [{ slug: 'first', name: 'First', models: ['alpha'] }]
  const { requests } = await serveHermes(t, (_req, res) => json(res.writeHead(status), { providers }))
  await reloadWorker()
  const request = { kind: 'listModels' }
  assert.deepEqual((await message(request)).models, [{ id: 'alpha', provider: 'first', label: 'alpha — First' }])
  providers = []
  assert.deepEqual(await message(request), { kind: 'listModels', models: [] })
  status = 404
  const unsupported = await message(request)
  assert.equal(unsupported.kind, 'error')
  assert.match(unsupported.message, /does not support the model catalog/)
  status = 503
  const failure = await message(request)
  assert.equal(failure.kind, 'error')
  assert.match(failure.message, /HTTP 503/)
  config = undefined
  assert.equal((await message(request)).kind, 'error')
  assert.deepEqual(requests, Array(4).fill('GET /api/model/options?include_unconfigured=false'))
})
