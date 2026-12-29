import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as review from '../src/review.ts'

const pr = 'https://github.com/Automattic/harper/pull/5331'

test('Every GitHub PR tab maps to the same PR without queries or fragments', () => {
  for (const suffix of [
    '',
    '/',
    '/files#diff-a',
    '/commits/abc',
    '/checks?check_run_id=2',
    '/changes/abc?x=y',
    '?w=1#issuecomment-1',
  ]) {
    assert.equal(review.prUrl(pr + suffix), pr)
  }
  for (const other of [
    'http://github.com/a/b/pull/1',
    'https://github.com.example/a/b/pull/1',
    'https://github.com/a/b/issues/7',
    'https://github.com/a/b/pulls',
    `${pr}x`,
    'not a URL',
  ]) {
    assert.equal(review.prUrl(other), null)
  }
})

test('The review request preserves the literal prompt and only appends the canonical URL', () => {
  const input = `Review this PR for simplicity and verifiability.\n\n${pr}`
  assert.equal(typeof review.reviewRequest, 'function')
  assert.deepEqual(review.reviewRequest(pr, { model: '', effort: '' }), { input })
  assert.deepEqual(review.reviewRequest(pr, { model: 'repo/model', effort: 'high' }), {
    input,
    model: 'repo/model',
    model_options: { reasoning: { effort: 'high' } },
  })
})

test('A blank prompt restores the default and a custom prompt keeps its formatting', () => {
  const options = { model: '', effort: '' }
  const request = (prompt) => review.reviewRequest(pr, { ...options, prompt })
  assert.deepEqual(request('  \n '), request())
  assert.deepEqual(request('Check tests.\n  Focus on errors.'), { input: `Check tests.\n  Focus on errors.\n\n${pr}` })
})

test('Repository PR lists have one unfiltered URL and a separate default prompt', () => {
  const url = 'https://github.com/automattic/harper/pulls'
  assert.equal(review.prListUrl('https://github.com/Automattic/Harper/pulls/?q=is%3Aclosed&page=2#results'), url)
  assert.equal(review.prListUrl(pr), null)
  assert.equal(review.prListUrl('https://github.com.example/automattic/harper/pulls'), null)
  assert.deepEqual(review.reviewRequest(url, { model: '', effort: '', prompt: '  ' }), {
    input: `Triage all open PRs in the repository linked below.\n\n${url}`,
  })
})

test('Speed selects a service tier independently of thinking effort', () => {
  const request = (speed, effort = '') => review.reviewRequest(pr, { model: '', effort, speed }).model_options
  assert.equal(request(''), undefined)
  assert.deepEqual(request('normal'), { service_tier: null })
  assert.deepEqual(request('priority'), { service_tier: 'priority' })
  assert.deepEqual(request('ultrafast', 'high'), { service_tier: 'ultrafast', reasoning: { effort: 'high' } })
})

test('Server addresses support path prefixes but never carry credentials, queries or unsafe HTTP', () => {
  assert.equal(typeof review.settings, 'function')
  const defaults = {
    api: 'http://127.0.0.1:8642/v1/',
    web: 'https://chat.example/app/',
    key: 'test-only',
    model: ' model ',
    effort: 'high',
  }
  assert.deepEqual(review.settings(defaults), {
    ...defaults,
    api: 'http://127.0.0.1:8642',
    web: 'https://chat.example/app',
    model: 'model',
  })
  assert.equal(review.hostPattern('http://localhost:8642/foo'), 'http://localhost:8642/*')
  assert.equal(review.hostPattern('https://server.example:9111/p/work'), 'https://server.example:9111/*')
  for (const url of [
    'http://server.example',
    'javascript:void(0)',
    'https://a:***@x.net',
    'https://x.net/?key=1',
    'https://x.net/#/test',
    '',
  ]) {
    for (const field of ['api', 'web']) assert.throws(() => review.settings({ ...defaults, [field]: url }))
  }
  for (const bad of [{ key: '' }, { key: 'a\nb' }, { effort: 'whatever' }, { speed: 'fast' }])
    assert.throws(() => review.settings({ ...defaults, ...bad }))
})

test('Split View targets the configured Webapp and the returned session, not the run', () => {
  assert.equal(typeof review.splitOptions, 'function')
  const source = { id: 42, windowId: 3, pinned: true, splitViewId: -1 }
  assert.deepEqual(review.splitOptions(source, 'https://chat.example/app', 'id#? /1'), {
    url: 'https://chat.example/app/#/id%23%3F%20%2F1',
    splitWithTabId: 42,
    windowId: 3,
    pinned: true,
    active: true,
  })
  assert.throws(() => review.splitOptions({ ...source, splitViewId: 7 }, 'https://chat.example', 'id'), /split/i)
})

test('Previous settings can include a local Web UI permission', () => {
  assert.equal(typeof review.previousPermissions, 'function')
  const api = 'http://127.0.0.1:8642'
  assert.deepEqual(review.previousPermissions({ api, web: 'http://127.0.0.1:9120' }), [
    'http://127.0.0.1:8642/*',
    'http://127.0.0.1:9120/*',
  ])
  assert.deepEqual(review.previousPermissions({ api, web: 'https://chat.example' }), ['http://127.0.0.1:8642/*'])
  assert.deepEqual(review.previousPermissions({ api, web: `${api}/web` }), ['http://127.0.0.1:8642/*'])
})

test('A review choice keeps valid values and falls back to defaults for invalid ones', () => {
  assert.deepEqual(review.reviewChoice({ model: ' picked ', effort: 'high', speed: 'priority' }), {
    model: 'picked',
    effort: 'high',
    speed: 'priority',
  })
  assert.deepEqual(review.reviewChoice({ model: 42, effort: 'ludicrous', speed: 'warp' }), {
    model: '',
    effort: '',
    speed: '',
  })
  assert.deepEqual(review.reviewChoice(undefined), { model: '', effort: '', speed: '' })
})
