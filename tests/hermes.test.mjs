import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'vitest'
import * as client from '../src/background/hermes.ts'

const pr = 'https://github.com/org/repo/pull/2'

// Loopback transport fixture. No accounts or external providers are involved.
async function fixture(t, handle) {
  const server = createServer(handle).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.onTestFinished(() => new Promise((resolve) => server.close(resolve)))
  return { api: `http://127.0.0.1:${server.address().port}/p/work`, key: 'test-only', model: 'm', effort: 'low' }
}

test('Runs use bearer auth and an idempotency key, then poll by run ID and return the real session ID', async (t) => {
  assert.equal(typeof client.startRun, 'function')
  const calls = []
  const config = await fixture(t, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    calls.push({
      method: req.method,
      path: req.url,
      key: req.headers['idempotency-key'],
      auth: req.headers.authorization,
      body,
    })
    res.writeHead(req.method === 'POST' ? 202 : 200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify(
        req.method === 'POST'
          ? { run_id: 'run_1', status: 'queued' }
          : { run_id: 'run_1', status: 'completed', session_id: 's2', output: 'test result' },
      ),
    )
  })
  const input = `Review the tests.\n\n${pr}`
  const run = await client.startRun(config, input, 'unique-key')
  assert.equal(run, 'run_1')
  assert.deepEqual(await client.readRun(config, run), { phase: 'complete', session: 's2', text: 'test result' })
  assert.deepEqual(
    calls.map(({ method, path }) => [method, path]),
    [
      ['POST', '/p/work/v1/runs'],
      ['GET', '/p/work/v1/runs/run_1'],
    ],
  )
  assert.equal(calls[0].key, 'unique-key')
  assert.ok(calls.every((c) => c.auth === 'Bearer test-only'))
  assert.deepEqual(JSON.parse(calls[0].body), {
    input,
    model: 'm',
    model_options: { reasoning: { effort: 'low' } },
  })
})

test('Triage sends its instructions and repository list link through the same runs endpoint', async (t) => {
  const url = 'https://github.com/org/repo/pulls'
  const calls = []
  const config = await fixture(t, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    calls.push([req.method, req.url, JSON.parse(body).input])
    res.end(JSON.stringify({ run_id: 'triage' }))
  })
  const input = `Triage all open PRs in the repository linked below.\n\n${url}`
  assert.equal(await client.startRun(config, input, 'triage-key'), 'triage')
  assert.deepEqual(calls, [['POST', '/p/work/v1/runs', input]])
})

test('Status checks distinguish pending approvals, terminal failures, and incomplete results', async (t) => {
  const config = await fixture(t, (req, res) => {
    const status = req.url.split('/').at(-1)
    res.end(JSON.stringify({ status, run_id: status, output: 'not a completed session' }))
  })
  assert.deepEqual(await client.readRun(config, 'queued'), {
    phase: 'running',
    message: 'Accepted by Hermes; waiting to start.',
  })
  assert.match((await client.readRun(config, 'waiting_for_approval')).message, /approval/i)
  assert.equal((await client.readRun(config, 'unknown')).phase, 'running')
  for (const state of ['failed', 'cancelled', 'completed', 'unrecognized']) {
    assert.equal((await client.readRun(config, state)).phase, 'failed')
  }
})

test('A service error, credential leak or redirect cannot appear as a review', async (t) => {
  const config = await fixture(t, (req, res) => {
    const n = Number(req.url.split('/').at(-1))
    res.writeHead(n, n === 302 ? { location: '/elsewhere' } : {})
    res.end(req.headers.authorization)
  })
  await assert.rejects(client.readRun(config, '401'), /API server key/)
  await assert.rejects(client.readRun(config, '403'), /origin/)
  await assert.rejects(client.readRun(config, '302'), (err) => !err.message.includes('test-only'))
  await assert.rejects(client.readRun(config, '503'), /503/)
  assert.equal((await client.readRun(config, '404')).phase, 'failed')
})

test('An archive retry reuses the same session and requires an explicit archive confirmation', async (t) => {
  const calls = []
  let archived = false
  const config = await fixture(t, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    calls.push([req.method, req.url, JSON.parse(body)])
    if (req.method === 'POST') {
      res.writeHead(409).end(JSON.stringify({ error: { code: 'session_exists' } }))
    } else {
      res.end(JSON.stringify({ session: { id: 'saved-session', archived } }))
    }
  })
  await assert.rejects(client.prepareArchivedSession(config, 'saved-session'), /did not confirm the session archive/)
  archived = true
  await client.prepareArchivedSession(config, 'saved-session')
  assert.deepEqual(calls, [
    ['POST', '/p/work/api/sessions', { id: 'saved-session' }],
    ['PATCH', '/p/work/api/sessions/saved-session', { archived: true }],
    ['POST', '/p/work/api/sessions', { id: 'saved-session' }],
    ['PATCH', '/p/work/api/sessions/saved-session', { archived: true }],
  ])
})

test('The model catalog keeps provider pairs and returns only picker fields', async (t) => {
  const calls = []
  const config = await fixture(t, (req, res) => {
    calls.push([req.method, req.url, req.headers.authorization])
    res.end(
      JSON.stringify({
        providers: [
          { slug: 'second', name: 'Second', models: ['shared', null], pricing: { shared: 2 } },
          { slug: 'first', name: 'First', models: ['shared', ' alpha ', 'shared', {}] },
          { slug: 'inactive', authenticated: false, models: ['hidden'] },
          { name: 'No ID', models: ['hidden'] },
          null,
        ],
      }),
    )
  })
  assert.deepEqual(await client.listModels(config), [
    { id: 'alpha', provider: 'first', label: 'alpha — First' },
    { id: 'shared', provider: 'first', label: 'shared — First' },
    { id: 'shared', provider: 'second', label: 'shared — Second' },
  ])
  assert.deepEqual(calls, [['GET', '/p/work/api/model/options?include_unconfigured=false', 'Bearer test-only']])
})
