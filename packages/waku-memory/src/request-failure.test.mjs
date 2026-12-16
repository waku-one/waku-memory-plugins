// requestFailure (request-failure.ts) and every caller that sends the saved
// key. Node's real fetch refuses a header value with a line break, and its
// error message quotes that value: "Bearer <key>". A key saved with a line
// break inside it must not reach stderr or stdout through that message.
// These tests use the real fetch. It refuses the header before it opens a
// connection, so nothing here reaches the network.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { actOff } from './act.ts'
import { postConsent } from './capture.ts'
import { handleHookEvent } from './hook.ts'
import { failureSummary, requestFailure } from './request-failure.ts'
import { run } from './cli.ts'

const KEY = 'mem_sk_first\nsecond-half-of-the-key'
const HALF = 'mem_sk_first'

function home() {
  const dir = mkdtempSync(join(tmpdir(), 'waku-request-failure-'))
  mkdirSync(join(dir, '.waku-memory'), { recursive: true })
  writeFileSync(join(dir, '.waku-memory', 'config.json'), JSON.stringify({ url: 'https://api.example.test', key: KEY }))
  return dir
}

async function captured(fn) {
  const printed = []
  const real = { log: console.log, error: console.error }
  console.log = (...args) => printed.push(args.join(' '))
  console.error = (...args) => printed.push(args.join(' '))
  try {
    await fn()
  } finally {
    console.log = real.log
    console.error = real.error
  }
  return printed
}

test('the real fetch error for a key with a line break quotes the key, and requestFailure does not', async () => {
  const err = await fetch('https://api.example.test/x', { headers: { Authorization: `Bearer ${KEY}` } }).catch((e) => e)
  assert.ok(`${err.message} ${err.cause?.message ?? ''}`.includes(HALF))
  assert.ok(!requestFailure(err).includes(HALF))
  assert.equal(requestFailure({ cause: { code: 'ECONNREFUSED' } }), ' (ECONNREFUSED)')
  assert.equal(requestFailure(Object.assign(new Error('x'), { name: 'TimeoutError' })), ' (no answer in time)')
  assert.equal(requestFailure({ cause: { code: 'not a code; Bearer x' } }), '')
  assert.equal(requestFailure('a string'), '')
})

test('the hook prints no line holding the key, and returns as before', async () => {
  const dir = home()
  try {
    const transcriptPath = join(dir, 'transcript.jsonl')
    writeFileSync(transcriptPath, JSON.stringify({ type: 'user', message: { role: 'user', content: 'abc' } }) + '\n')
    const out = []
    const events = [
      { hook_event_name: 'SessionStart', session_id: 's1', source: 'startup', cwd: dir },
      { hook_event_name: 'UserPromptSubmit', session_id: 's1', prompt: 'abc', cwd: dir },
      { hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: dir },
      { hook_event_name: 'Stop', session_id: 's1', transcript_path: transcriptPath, cwd: dir },
      { hook_event_name: 'SessionEnd', session_id: 's1', transcript_path: transcriptPath, cwd: dir },
    ]
    const printed = await captured(async () => {
      for (const event of events) {
        await handleHookEvent(event, { configDir: join(dir, '.waku-memory'), fetchImpl: fetch, stdout: (t) => out.push(t) })
      }
    })
    assert.ok(printed.length > 0)
    for (const line of [...printed, ...out]) assert.ok(!line.includes(HALF), line)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the hook command run as Claude Code runs it still exits 0 and prints no key', () => {
  const dir = home()
  try {
    const index = fileURLToPath(new URL('./index.ts', import.meta.url))
    const run = spawnSync(process.execPath, [index, 'hook'], {
      input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's1', prompt: 'abc', cwd: dir }),
      env: { ...process.env, HOME: dir, USERPROFILE: dir },
      encoding: 'utf8',
      timeout: 30_000,
    })
    assert.equal(run.status, 0, run.stderr)
    assert.ok(!`${run.stdout}${run.stderr}`.includes(HALF), run.stderr)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('act off and the Auto-save switch print no line holding the key', async () => {
  const dir = home()
  try {
    const lines = []
    const ok = await actOff({
      configDir: join(dir, '.waku-memory'),
      settingsPath: join(dir, '.claude', 'settings.json'),
      codexHooksPath: join(dir, '.codex', 'hooks.json'),
      writeSettingsJson: () => {},
      writeJsonFile: () => {},
      fetchImpl: fetch,
      log: (l) => lines.push(l),
      error: (l) => lines.push(l),
    })
    assert.equal(ok, false)
    assert.deepEqual(lines, ['The act channel hook was removed, but Waku could not turn the switch off: the request failed.'])

    const posted = await postConsent(fetch, 'https://api.example.test', KEY, 'claude_code', true)
    assert.equal(posted.ok, false)
    assert.equal(posted.message, 'PUT /capture/claude_code failed')
    assert.ok(!posted.message.includes(HALF))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('failureSummary names the class and the code, never the message', () => {
  const err = new TypeError(`Headers.append: "Bearer ${KEY}" is an invalid header value.`, { cause: { code: 'UND_ERR_INVALID_ARG' } })
  assert.equal(failureSummary(err), 'TypeError (UND_ERR_INVALID_ARG)')
  assert.equal(failureSummary(new TypeError(`Bearer ${KEY}`)), 'TypeError')
  assert.equal(failureSummary(`Bearer ${KEY}`), 'Error')
  assert.equal(failureSummary(Object.assign(new Error('x'), { name: `Bearer ${KEY}` })), 'Error')
})

test('a command that throws prints "unexpected failure" with no line holding the key', async () => {
  const dir = home()
  const before = { home: process.env.HOME, log: console.log, error: console.error }
  const printed = []
  process.env.HOME = dir
  // act status prints through console.log. The first print throws a
  // TypeError whose message holds the key, so the error escapes the
  // command and reaches run()'s own catch.
  console.log = () => {
    throw new TypeError(`Headers.append: "Bearer ${KEY}" is an invalid header value.`)
  }
  console.error = (...args) => printed.push(args.join(' '))
  process.exitCode = undefined
  try {
    run(['act', 'status'])
    for (let i = 0; i < 200 && process.exitCode === undefined; i++) await new Promise((r) => setTimeout(r, 5))
    assert.equal(process.exitCode, 1)
  } finally {
    process.env.HOME = before.home
    console.log = before.log
    console.error = before.error
    process.exitCode = undefined
    rmSync(dir, { recursive: true, force: true })
  }
  assert.deepEqual(printed, ['waku-memory act: unexpected failure -- TypeError.'])
  for (const line of printed) assert.ok(!line.includes(HALF), line)
})
