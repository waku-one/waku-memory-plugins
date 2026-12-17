// spec 118 D16, acceptance 33: `table import <file>` makes the two
// table.import calls and the PUT, and prints D16's sentence. With no saved
// key it prints "Run npx waku-memory login first." and sends nothing. A fake
// MCP endpoint and a fake upload address answer every request: nothing here
// touches a real home directory or the network.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { dispatch, printUsage, run } from './cli.ts'
import { SHIM_VERSION } from './hook.ts'
import {
  BAD_KEY,
  EMPTY,
  FORMATS,
  KEY_REFUSED,
  NOT_RECEIVED,
  MAX_FILE_BYTES,
  NO_KEY,
  TABLES_OFF,
  TOO_LARGE,
  UNREADABLE,
  WRONG_FORMAT,
  printable,
  refusalSentence,
  resolvePath,
  tableImport,
} from './table-import.ts'

const KEY = 'waku_sk_' + 'k'.repeat(32)
const TABLE = '3f9c2d1e-4b5a-4c6d-8e7f-0a1b2c3d4e5f'
const SESSION = 'session-abc'
const UPLOAD_URL = 'https://uploads.example.test/table-uploads/owner/table?X-Amz-Signature=sig'
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const LINK = `https://www.waku.one/tables/${TABLE}`
const SENTENCE = `Open ${LINK} to choose which columns stay hidden. Nothing is shared until you do.`

// Vera's "LinkedIn investors" file: 812 rows and 10 columns, as the
// backend's tests/table_fixture.py writes it.
function fixtureCsv() {
  const headers = ['Name', 'Firm', 'Title', 'Stage focus', 'Sector focus', 'Location', 'LinkedIn URL', 'Email', 'Phone', 'Notes']
  const lines = [headers.join(',')]
  for (let i = 0; i < 812; i++) {
    const n = String(i).padStart(3, '0')
    const seed = i % 12 === 5 && Math.floor(i / 12) < 64
    lines.push(
      [
        `Investor ${n}`,
        `Fund ${String(i % 40).padStart(2, '0')} Capital`,
        i % 3 ? 'Partner' : 'Principal',
        seed ? '"Seed, Series A"' : i % 2 ? 'Series B' : 'Growth',
        ['Fintech', 'Climate', 'Health', 'AI'][i % 4],
        ['San Francisco', 'London', 'Berlin', 'Singapore'][i % 4],
        `https://www.linkedin.com/in/investor-${n}`,
        `investor${n}@fund${String(i % 40).padStart(2, '0')}.vc`,
        `+1 415 555 ${String(i).padStart(4, '0')}`,
        `"Met at the ${n} demo day and talked about pricing, hiring and the next round."`,
      ].join(','),
    )
  }
  return Buffer.from(lines.join('\r\n') + '\r\n', 'utf8')
}

function place({ key = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'waku-table-'))
  const configDir = join(root, '.waku-memory')
  mkdirSync(configDir)
  if (key) writeFileSync(join(configDir, 'config.json'), JSON.stringify({ url: 'https://api.example.test/', key: KEY }))
  const downloads = join(root, 'Downloads')
  mkdirSync(downloads)
  return { root, configDir, downloads }
}

function json(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  })
}

function toolResult(id, value) {
  return json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value } })
}

function toolError(id, text) {
  return json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: true } })
}

// The answer to the first call, for the `filename` and `size` it was sent.
function firstAnswer({ filename, size }, contentType = XLSX) {
  assert.ok(Number.isInteger(size) && size > 0 && size <= MAX_FILE_BYTES, `size ${size}`)
  return {
    table: TABLE,
    state: 'uploading',
    upload_url: UPLOAD_URL,
    upload_headers: { 'Content-Type': contentType },
    expires_at: '2026-12-16T10:15:00+00:00',
    command: `curl -sS --fail -X PUT -H 'Content-Type: ${contentType}' --upload-file '${filename}' '${UPLOAD_URL}'`,
    message: `Run the command, then call table.import with table ${TABLE}.`,
  }
}

// A fake MCP endpoint at https://api.example.test/mcp and a fake upload
// address. `tool(args, id)` answers each tools/call; `put(init)` answers
// the PUT. Every request is recorded with its headers and body.
function fakeWaku({ tool, put = () => new Response(null, { status: 200 }), initialize } = {}) {
  const requests = []
  const fetchImpl = async (url, init = {}) => {
    const headers = Object.fromEntries(new Headers(init.headers ?? {}).entries())
    const record = { url: String(url), method: init.method ?? 'GET', headers, body: init.body, redirect: init.redirect, signal: init.signal }
    requests.push(record)
    if (record.url === UPLOAD_URL) return put(record)
    assert.equal(record.url, 'https://api.example.test/mcp')
    if (record.method === 'DELETE') return new Response(null, { status: 200 })
    const message = JSON.parse(init.body)
    record.message = message
    if (message.method === 'initialize') {
      if (initialize) return initialize(message)
      return json(
        { jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'waku' } } },
        { headers: { 'mcp-session-id': SESSION } },
      )
    }
    if (message.method === 'notifications/initialized') return new Response(null, { status: 202 })
    if (message.method === 'tools/call') return tool(message.params, message.id)
    throw new Error(`unexpected method ${message.method}`)
  }
  return { fetchImpl, requests }
}

function output() {
  const out = []
  const err = []
  return { out, err, log: (line) => out.push(line), error: (line) => err.push(line) }
}

function deps(where, waku, lines) {
  return { configDir: where.configDir, home: where.root, cwd: where.downloads, platform: 'linux', fetchImpl: waku.fetchImpl, log: lines.log, error: lines.error }
}

// The two answers of a import that goes well.
function standard(params, id) {
  return params.arguments.table
    ? toolResult(id, { table: TABLE, state: 'reading', link: LINK, message: SENTENCE })
    : toolResult(id, firstAnswer(params.arguments, 'text/csv'))
}

function withFixture(options) {
  const where = place(options)
  const file = join(where.downloads, 'LinkedIn investors.csv')
  writeFileSync(file, fixtureCsv())
  return { where, file }
}

function toolCalls(requests) {
  return requests.filter((r) => r.message?.method === 'tools/call').map((r) => r.message.params)
}

test('the fixture: two table.import calls and one PUT, then D16 sentence', async () => {
  const where = place()
  const file = join(where.downloads, 'LinkedIn investors.csv')
  const data = fixtureCsv()
  writeFileSync(file, data)
  const waku = fakeWaku({
    tool: (params, id) =>
      params.arguments.table ? toolResult(id, { table: TABLE, state: 'reading', link: LINK, message: SENTENCE }) : toolResult(id, firstAnswer(params.arguments, 'text/csv')),
  })
  const lines = output()

  assert.equal(await tableImport(deps(where, waku, lines), file), true)

  assert.deepEqual(toolCalls(waku.requests), [
    { name: 'table.import', arguments: { filename: 'LinkedIn investors.csv', size: data.length } },
    { name: 'table.import', arguments: { table: TABLE } },
  ])
  const puts = waku.requests.filter((r) => r.method === 'PUT')
  assert.equal(puts.length, 1)
  assert.deepEqual(puts[0].headers, { 'content-type': 'text/csv' })
  assert.deepEqual(Buffer.from(puts[0].body), data)
  // The PUT comes between the two calls.
  const order = waku.requests.map((r) => (r.method === 'PUT' ? 'PUT' : r.message?.params?.arguments ? Object.keys(r.message.params.arguments).join('+') : r.method + ':' + (r.message?.method ?? '')))
  assert.deepEqual(order, ['POST:initialize', 'POST:notifications/initialized', 'filename+size', 'PUT', 'table', 'DELETE:'])
  assert.deepEqual(lines.out, [SENTENCE])
  assert.deepEqual(lines.err, [])
})

test('every MCP request carries the saved key, the PUT carries none, and no line prints it', async () => {
  const where = place()
  const file = join(where.downloads, 'LinkedIn investors.xlsx')
  writeFileSync(file, Buffer.from('PK\u0003\u0004 not really a workbook'))
  const waku = fakeWaku({
    tool: (params, id) =>
      params.arguments.table ? toolResult(id, { table: TABLE, state: 'reading', link: LINK, message: SENTENCE }) : toolResult(id, firstAnswer(params.arguments)),
  })
  const lines = output()

  assert.equal(await tableImport(deps(where, waku, lines), file), true)

  for (const r of waku.requests.filter((r) => r.url !== UPLOAD_URL)) {
    assert.equal(r.headers.authorization, `Bearer ${KEY}`)
  }
  const after = waku.requests.filter((r) => r.message && r.message.method !== 'initialize')
  for (const r of after) assert.equal(r.headers['mcp-session-id'], SESSION)
  const put = waku.requests.find((r) => r.method === 'PUT')
  assert.equal(put.headers.authorization, undefined)
  assert.deepEqual(put.headers, { 'content-type': XLSX })
  const printed = [...lines.out, ...lines.err].join('\n')
  assert.ok(!printed.includes(KEY))
  assert.ok(!printed.includes('X-Amz-Signature'))
})

test('with no saved key it prints the login sentence and sends nothing', async () => {
  const where = place({ key: false })
  const file = join(where.downloads, 'LinkedIn investors.csv')
  writeFileSync(file, fixtureCsv())
  const waku = fakeWaku({ tool: () => assert.fail('no call') })
  const lines = output()

  assert.equal(await tableImport(deps(where, waku, lines), file), false)
  assert.deepEqual(lines.err, [NO_KEY])
  assert.deepEqual(lines.err, ['Run npx waku-memory login first.'])
  assert.equal(waku.requests.length, 0)
})

test('a file of another type, over 10 MB, empty or missing is refused before any request', async () => {
  const where = place()
  const pdf = join(where.downloads, 'investors.pdf')
  writeFileSync(pdf, 'x')
  const big = join(where.downloads, 'big.xlsx')
  writeFileSync(big, '')
  truncateSync(big, MAX_FILE_BYTES + 1)
  const exact = join(where.downloads, 'exact.csv')
  writeFileSync(exact, '')
  const empty = join(where.downloads, 'empty.csv')
  writeFileSync(empty, '')
  const cases = [
    [pdf, WRONG_FORMAT],
    [big, TOO_LARGE],
    [empty, EMPTY],
    [join(where.downloads, 'gone.csv'), `No file exists at ${join(where.downloads, 'gone.csv')}.`],
    [where.downloads + '/folder.csv', `No file exists at ${where.downloads}/folder.csv.`],
  ]
  mkdirSync(join(where.downloads, 'folder.csv'))
  for (const [file, sentence] of cases) {
    const waku = fakeWaku({ tool: () => assert.fail('no call') })
    const lines = output()
    assert.equal(await tableImport(deps(where, waku, lines), file), false, file)
    assert.deepEqual(lines.err, [sentence])
    assert.equal(waku.requests.length, 0)
  }
  // Exactly 10 MB is allowed through.
  truncateSync(exact, MAX_FILE_BYTES)
  const waku = fakeWaku({
    tool: (params, id) =>
      params.arguments.table ? toolResult(id, { table: TABLE, state: 'reading', link: LINK, message: SENTENCE }) : toolResult(id, firstAnswer(params.arguments, 'text/csv')),
  })
  const lines = output()
  assert.equal(await tableImport(deps(where, waku, lines), exact), true)
  assert.equal(toolCalls(waku.requests)[0].arguments.size, MAX_FILE_BYTES)
})

test('a refusal of the first call prints its sentence and uploads nothing', async () => {
  const where = place()
  const file = join(where.downloads, 'LinkedIn investors.csv')
  writeFileSync(file, fixtureCsv())
  const sentence = "Only a person owns a table. A space's own agent cannot import one."
  const waku = fakeWaku({ tool: (_, id) => toolError(id, JSON.stringify({ code: 'table_needs_person', message: sentence })) })
  const lines = output()

  assert.equal(await tableImport(deps(where, waku, lines), file), false)
  assert.deepEqual(lines.err, [sentence])
  assert.equal(waku.requests.filter((r) => r.method === 'PUT').length, 0)
  assert.equal(toolCalls(waku.requests).length, 1)
})

test('a failed PUT prints its status and makes no second call', async () => {
  const where = place()
  const file = join(where.downloads, 'LinkedIn investors.csv')
  writeFileSync(file, fixtureCsv())
  const waku = fakeWaku({
    tool: (params, id) => toolResult(id, firstAnswer(params.arguments, 'text/csv')),
    put: () => new Response('<Error>SignatureDoesNotMatch</Error>', { status: 403 }),
  })
  const lines = output()

  assert.equal(await tableImport(deps(where, waku, lines), file), false)
  assert.deepEqual(lines.err, ['This command could not send LinkedIn investors.csv to Waku (status 403).'])
  assert.equal(toolCalls(waku.requests).length, 1)
})

test('a second call that fails the table prints the server sentence', async () => {
  const where = place()
  const file = join(where.downloads, 'LinkedIn investors.csv')
  writeFileSync(file, fixtureCsv())
  const mismatch = 'The file that arrived does not match the size declared.'
  const waku = fakeWaku({
    tool: (params, id) =>
      params.arguments.table ? toolResult(id, { table: TABLE, state: 'failed', message: mismatch }) : toolResult(id, firstAnswer(params.arguments, 'text/csv')),
  })
  const lines = output()

  assert.equal(await tableImport(deps(where, waku, lines), file), false)
  assert.deepEqual(lines.err, [mismatch])
  assert.deepEqual(lines.out, [])
})

test('a person whom tables do not reach reads one plain sentence', async () => {
  const where = place()
  const file = join(where.downloads, 'LinkedIn investors.csv')
  writeFileSync(file, fixtureCsv())
  for (const text of ['missing required argument: table.import', 'unknown tool: table.import']) {
    const waku = fakeWaku({ tool: (_, id) => toolError(id, text) })
    const lines = output()
    assert.equal(await tableImport(deps(where, waku, lines), file), false)
    assert.deepEqual(lines.err, [TABLES_OFF])
  }
})

test('a key the server does not accept is said in one sentence', async () => {
  const where = place()
  const file = join(where.downloads, 'LinkedIn investors.csv')
  writeFileSync(file, fixtureCsv())
  const waku = fakeWaku({ tool: () => assert.fail('no call'), initialize: () => json({ detail: 'invalid token' }, { status: 401 }) })
  const lines = output()

  assert.equal(await tableImport(deps(where, waku, lines), file), false)
  assert.deepEqual(lines.err, [KEY_REFUSED])
  assert.ok(!lines.err.join('\n').includes(KEY))
})

test('an answer sent as an event stream is read too', async () => {
  const where = place()
  const file = join(where.downloads, 'LinkedIn investors.csv')
  writeFileSync(file, fixtureCsv())
  const sse = (id, value) =>
    new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(value) }] } })}\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    })
  const waku = fakeWaku({
    tool: (params, id) =>
      params.arguments.table ? sse(id, { table: TABLE, state: 'reading', link: LINK, message: SENTENCE }) : sse(id, firstAnswer(params.arguments, 'text/csv')),
  })
  const lines = output()

  assert.equal(await tableImport(deps(where, waku, lines), file), true)
  assert.deepEqual(lines.out, [SENTENCE])
})

test('a quoted path that starts with ~/ is read from the home folder', async () => {
  const where = place()
  writeFileSync(join(where.downloads, 'LinkedIn investors.csv'), fixtureCsv())
  assert.equal(resolvePath('~/Downloads/LinkedIn investors.csv', where.root, '/elsewhere'), join(where.downloads, 'LinkedIn investors.csv'))
  assert.equal(resolvePath('x.csv', where.root, where.downloads), join(where.downloads, 'x.csv'))
  // "~\\" is a home path on Windows only. Elsewhere it is a file name.
  assert.equal(resolvePath('~\\x.csv', where.root, where.downloads, 'linux'), join(where.downloads, '~\\x.csv'))
  assert.equal(resolvePath('~\\x.csv', where.root, where.downloads, 'win32'), join(where.root, 'x.csv'))
  const waku = fakeWaku({
    tool: (params, id) =>
      params.arguments.table ? toolResult(id, { table: TABLE, state: 'reading', link: LINK, message: SENTENCE }) : toolResult(id, firstAnswer(params.arguments, 'text/csv')),
  })
  const lines = output()
  assert.equal(await tableImport({ ...deps(where, waku, lines), cwd: '/elsewhere' }, '~/Downloads/LinkedIn investors.csv'), true)
  assert.equal(toolCalls(waku.requests)[0].arguments.filename, 'LinkedIn investors.csv')
})

test('refusalSentence prints the server sentence and nothing else', () => {
  assert.equal(refusalSentence(JSON.stringify({ code: 'table_format', message: WRONG_FORMAT })), WRONG_FORMAT)
  assert.equal(refusalSentence(JSON.stringify({ code: 'table_not_arrived', message: 'The file has not arrived.' })), NOT_RECEIVED)
  assert.equal(refusalSentence('not found'), 'Waku did not find this table.')
  assert.equal(refusalSentence('invalid argument: size is the file\'s size in bytes'), "Waku refused the import (invalid argument: size is the file's size in bytes).")
})

test('dispatch: table import takes one file', () => {
  assert.deepEqual(dispatch(['table', 'import', '~/Downloads/LinkedIn investors.xlsx']), {
    kind: 'table-import',
    file: '~/Downloads/LinkedIn investors.xlsx',
  })
  assert.equal(dispatch(['table', 'import']).kind, 'bad-flag')
  assert.equal(dispatch(['table', 'import', '~/Downloads/LinkedIn', 'investors.xlsx']).kind, 'bad-flag')
  assert.equal(dispatch(['table']).kind, 'bad-flag')
  assert.equal(dispatch(['table', 'export', 'x.csv']).kind, 'bad-flag')
})

// The usage text names the command, so `npx waku-memory --help` shows it.
test('the usage text and the README name the command', () => {
  const printed = []
  const real = console.log
  console.log = (line = '') => printed.push(String(line))
  try {
    printUsage()
  } finally {
    console.log = real
  }
  assert.ok(printed.includes('Usage: npx waku-memory table import <file>'))
  assert.ok(printed.some((line) => line.includes('You choose') ) && printed.some((line) => line.includes('which columns stay hidden on that page.')))
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  assert.ok(readme.includes('npx waku-memory table import <file>'))
})

// --- review fixes: secrets, addresses, the last call, printed text ---------

// Node's real errors for the two cases that quote a secret: a header value
// it refuses, and a URL it cannot parse.
async function realFetchErrors(key) {
  const header = await fetch('https://api.example.test/mcp', { headers: { Authorization: `Bearer ${key}` } }).catch((err) => err)
  const address = await fetch(`htps//uploads.example.test/x?X-Amz-Signature=${key}`).catch((err) => err)
  return [header, address]
}

test('the real fetch error for a key with a line break quotes the key, and no printed line does', async () => {
  const key = 'waku_sk_first\nsecond'
  const [header, address] = await realFetchErrors(key)
  // The premise: Node's own messages hold the secret.
  assert.ok(`${header.message} ${header.cause?.message ?? ''}`.includes('waku_sk_first'))
  assert.ok(address.message.includes('waku_sk_first'))

  // A saved key with a line break inside is refused before any request,
  // with the real fetch in place.
  const where = place({ key: false })
  writeFileSync(join(where.configDir, 'config.json'), JSON.stringify({ url: 'https://api.example.test', key }))
  const file = join(where.downloads, 'LinkedIn investors.csv')
  writeFileSync(file, fixtureCsv())
  let sent = 0
  const lines = output()
  const realFetch = (...args) => {
    sent++
    return fetch(...args)
  }
  assert.equal(await tableImport({ ...deps(where, { fetchImpl: realFetch }, lines), fetchImpl: realFetch }, file), false)
  assert.equal(sent, 0)
  assert.deepEqual(lines.err, [BAD_KEY])

  // And an error that quotes the key, thrown by any request, prints only
  // a fixed sentence.
  for (const err of [header, address]) {
    const { where: w, file: f } = withFixture()
    const quiet = output()
    const throwing = async () => {
      throw err
    }
    assert.equal(await tableImport({ ...deps(w, { fetchImpl: throwing }, quiet), fetchImpl: throwing }, f), false)
    assert.equal(quiet.err.length, 1)
    assert.match(quiet.err[0], /^This command could not reach Waku( \([A-Z_0-9]+\))?\.$/)
    assert.ok(!quiet.err.join('\n').includes('waku_sk_first'))
  }
})

test('a saved key with a line break at its end is trimmed, as a pasted key is', async () => {
  const where = place({ key: false })
  writeFileSync(join(where.configDir, 'config.json'), JSON.stringify({ url: 'https://api.example.test', key: `${KEY}\n` }))
  const file = join(where.downloads, 'LinkedIn investors.csv')
  writeFileSync(file, fixtureCsv())
  const waku = fakeWaku({ tool: standard })
  const lines = output()
  assert.equal(await tableImport(deps(where, waku, lines), file), true)
  assert.equal(waku.requests[0].headers.authorization, `Bearer ${KEY}`)
})

test('a PUT that cannot connect prints a fixed sentence and its code', async () => {
  const { where, file } = withFixture()
  const waku = fakeWaku({
    tool: standard,
    put: () => {
      throw new TypeError(`fetch failed for ${UPLOAD_URL}`, { cause: { code: 'ECONNRESET', message: UPLOAD_URL } })
    },
  })
  const lines = output()
  assert.equal(await tableImport(deps(where, waku, lines), file), false)
  assert.deepEqual(lines.err, ['This command could not send LinkedIn investors.csv to Waku (ECONNRESET).'])
})

test('an upload address that is not https is refused unprinted, and no request follows a redirect', async () => {
  for (const address of ['http://uploads.example.test/x?X-Amz-Signature=sig', 'not a url X-Amz-Signature=sig', 'file:///etc/passwd']) {
    const { where, file } = withFixture()
    const waku = fakeWaku({ tool: (params, id) => toolResult(id, { ...firstAnswer(params.arguments, 'text/csv'), upload_url: address }) })
    const lines = output()
    assert.equal(await tableImport(deps(where, waku, lines), file), false)
    assert.deepEqual(lines.err, [UNREADABLE])
    assert.equal(waku.requests.filter((r) => r.method === 'PUT').length, 0)
    assert.equal(toolCalls(waku.requests).length, 1)
  }
  const { where, file } = withFixture()
  const waku = fakeWaku({ tool: standard })
  assert.equal(await tableImport(deps(where, waku, output()), file), true)
  for (const r of waku.requests) {
    assert.equal(r.redirect, 'error', `${r.method} ${r.url}`)
    assert.ok(r.signal instanceof AbortSignal, `${r.method} ${r.url}`)
  }
})

test('upload headers that are not all text are refused before the PUT', async () => {
  for (const upload_headers of [{ 'Content-Type': 5 }, ['Content-Type', 'text/csv'], null, 'text/csv']) {
    const { where, file } = withFixture()
    const waku = fakeWaku({ tool: (params, id) => toolResult(id, { ...firstAnswer(params.arguments, 'text/csv'), upload_headers }) })
    const lines = output()
    assert.equal(await tableImport(deps(where, waku, lines), file), false)
    assert.deepEqual(lines.err, [UNREADABLE])
    assert.equal(waku.requests.filter((r) => r.method === 'PUT').length, 0)
  }
})

test('after a PUT Waku accepted, an unanswered last call still ends well', async () => {
  const unanswered = [
    () => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })
    },
    () => json({ detail: 'bad gateway' }, { status: 502 }),
    () => new Response('<html>not json</html>', { headers: { 'content-type': 'text/html' } }),
  ]
  for (const answer of unanswered) {
    const { where, file } = withFixture()
    const waku = fakeWaku({ tool: (params, id) => (params.arguments.table ? answer() : standard(params, id)) })
    const lines = output()
    assert.equal(await tableImport(deps(where, waku, lines), file), true)
    assert.deepEqual(lines.out, [
      'Waku has LinkedIn investors.csv. Waku starts to read it within 20 minutes.',
      'The draft then shows on Pending reviews on the Waku console.',
    ])
    assert.deepEqual(lines.err, [])
  }
  // The same failure before the PUT is a failure.
  const { where, file } = withFixture()
  const waku = fakeWaku({ tool: () => json({ detail: 'bad gateway' }, { status: 502 }) })
  const lines = output()
  assert.equal(await tableImport(deps(where, waku, lines), file), false)
  assert.deepEqual(lines.err, ['Waku answered with status 502.'])
  // A 4xx on the last call is not an unanswered call.
  const four = withFixture()
  const refused = fakeWaku({ tool: (params, id) => (params.arguments.table ? json({}, { status: 400 }) : standard(params, id)) })
  const four_lines = output()
  assert.equal(await tableImport(deps(four.where, refused, four_lines), four.file), false)
  assert.deepEqual(four_lines.err, ['Waku answered with status 400.'])
})

test('table_not_arrived tells the person to run this command again', async () => {
  const { where, file } = withFixture()
  const arrived = JSON.stringify({ code: 'table_not_arrived', message: 'The file has not arrived. Run the upload command, then call table.import again.' })
  const waku = fakeWaku({ tool: (params, id) => (params.arguments.table ? toolError(id, arrived) : standard(params, id)) })
  const lines = output()
  assert.equal(await tableImport(deps(where, waku, lines), file), false)
  assert.deepEqual(lines.err, [NOT_RECEIVED])
  assert.equal(NOT_RECEIVED, 'Waku did not receive the file. Run this command again.')
})

test('server text loses its control characters and stops at 500 characters', async () => {
  assert.equal(printable('\x1b[31mred\x1b[0m and \x1b]0;title\x07plain\x07 \x9b2Jx\u0085y'), 'red and plain x y')
  assert.equal([...printable('é'.repeat(600))].length, 501)
  const { where, file } = withFixture()
  const long = JSON.stringify({ code: 'table_format', message: '\x1b[2J' + 'Waku imports .xlsx and .csv files. '.repeat(40) })
  const waku = fakeWaku({ tool: (_, id) => toolError(id, long) })
  const lines = output()
  assert.equal(await tableImport(deps(where, waku, lines), file), false)
  assert.ok(!lines.err[0].includes('\x1b'))
  assert.equal([...lines.err[0]].length, 501)
  // A body over 1 MB is not read to its end.
  const big = withFixture()
  const huge = fakeWaku({ tool: (_, id) => toolError(id, 'x'.repeat(1024 * 1024 + 10)) })
  const big_lines = output()
  assert.equal(await tableImport(deps(big.where, huge, big_lines), big.file), false)
  assert.deepEqual(big_lines.err, [UNREADABLE])
})

test('the checks run on the real path of a link', async () => {
  const where = place()
  const secret = join(where.root, 'id_rsa')
  writeFileSync(secret, 'not a table')
  symlinkSync(secret, join(where.downloads, 'investors.csv'))
  const waku = fakeWaku({ tool: standard })
  const lines = output()
  assert.equal(await tableImport(deps(where, waku, lines), join(where.downloads, 'investors.csv')), false)
  assert.deepEqual(lines.err, ['investors.csv is a link to a file that is not an .xlsx, .csv or .docx file.'])
  // A link whose own name is not .csv or .xlsx gets the plain sentence.
  symlinkSync(secret, join(where.downloads, 'investors'))
  const plain = output()
  assert.equal(await tableImport(deps(where, fakeWaku({ tool: standard }), plain), join(where.downloads, 'investors')), false)
  assert.deepEqual(plain.err, [WRONG_FORMAT])
  assert.equal(waku.requests.length, 0)

  const real = join(where.root, 'LinkedIn investors.csv')
  writeFileSync(real, fixtureCsv())
  symlinkSync(real, join(where.downloads, 'latest.csv'))
  const ok = fakeWaku({ tool: standard })
  assert.equal(await tableImport(deps(where, ok, output()), join(where.downloads, 'latest.csv')), true)
  assert.equal(toolCalls(ok.requests)[0].arguments.filename, 'LinkedIn investors.csv')
})

test('every request after initialize carries the protocol version, and the client names its version', async () => {
  const { where, file } = withFixture()
  const waku = fakeWaku({ tool: standard })
  assert.equal(await tableImport(deps(where, waku, output()), file), true)
  const mcp = waku.requests.filter((r) => r.url !== UPLOAD_URL)
  assert.equal(mcp[0].headers['mcp-protocol-version'], undefined)
  assert.deepEqual(mcp[0].message.params.clientInfo, { name: 'table-import-command', version: SHIM_VERSION })
  for (const r of mcp.slice(1)) assert.equal(r.headers['mcp-protocol-version'], '2025-06-18', `${r.method} ${r.message?.method ?? ''}`)
  assert.equal(mcp.at(-1).method, 'DELETE')
})

test('a request with no answer stops at its timeout', async () => {
  const { where, file } = withFixture()
  const hanging = (url, init) =>
    new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))
  const lines = output()
  const started = Date.now()
  // AbortSignal.timeout's timer does not hold the process open by itself.
  const keepAlive = setInterval(() => {}, 1000)
  try {
    assert.equal(await tableImport({ ...deps(where, { fetchImpl: hanging }, lines), fetchImpl: hanging, timeouts: { mcp: 50, put: 50 } }, file), false)
  } finally {
    clearInterval(keepAlive)
  }
  assert.ok(Date.now() - started < 5000)
  assert.deepEqual(lines.err, ['This command could not reach Waku (no answer in time).'])
})

// run() sets the exit code the shell sees.
async function exitCodeOf(argv, home) {
  const before = { home: process.env.HOME, log: console.log, error: console.error }
  const printed = []
  process.env.HOME = home
  console.log = (line = '') => printed.push(String(line))
  console.error = (line = '') => printed.push(String(line))
  process.exitCode = undefined
  try {
    run(argv)
    for (let i = 0; i < 200 && process.exitCode === undefined; i++) await new Promise((r) => setTimeout(r, 5))
    return { code: process.exitCode, printed }
  } finally {
    process.env.HOME = before.home
    console.log = before.log
    console.error = before.error
    process.exitCode = undefined
  }
}

test('run: table import exits 0 on success and 1 on every failure', async () => {
  const { where, file } = withFixture()
  const realFetch = globalThis.fetch
  globalThis.fetch = fakeWaku({ tool: standard }).fetchImpl
  try {
    // config.json's url is https://api.example.test/, which the fake answers.
    const ok = await exitCodeOf(['table', 'import', file], where.root)
    assert.equal(ok.code, 0)
    assert.deepEqual(ok.printed, [SENTENCE])
  } finally {
    globalThis.fetch = realFetch
  }
  const noKey = place({ key: false })
  const missing = await exitCodeOf(['table', 'import', file], noKey.root)
  assert.equal(missing.code, 1)
  assert.deepEqual(missing.printed, [NO_KEY])
  assert.equal((await exitCodeOf(['table', 'import'], noKey.root)).code, 1)
  assert.equal((await exitCodeOf(['table', 'import', join(where.downloads, 'x.pdf')], where.root)).code, 1)
})

test('an event stream that stops at the timeout says Waku did not answer in time', async () => {
  const { where, file } = withFixture()
  // The answer to the first call starts, then never finishes. The stream
  // ends with the request's own signal, as a real fetch body does.
  const waku = fakeWaku({
    tool: (params, id) => {
      const signal = waku.requests.at(-1).signal
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`event: message\ndata: {"jsonrpc":"2.0","id":${id},"res`))
          signal.addEventListener('abort', () => controller.error(signal.reason))
        },
      })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const lines = output()
  const keepAlive = setInterval(() => {}, 1000)
  try {
    assert.equal(await tableImport({ ...deps(where, waku, lines), timeouts: { mcp: 100, put: 100 } }, file), false)
  } finally {
    clearInterval(keepAlive)
  }
  assert.deepEqual(lines.err, ['This command could not reach Waku (no answer in time).'])
})

test('a Word file is sent as it is, and the PUT carries the type Waku signed (C3)', async () => {
  const where = place()
  const file = join(where.downloads, 'Board minutes.docx')
  const data = Buffer.from('PK\u0003\u0004 not really a document')
  writeFileSync(file, data)
  const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  const waku = fakeWaku({
    tool: (params, id) =>
      params.arguments.table ? toolResult(id, { table: TABLE, state: 'reading', link: LINK, message: SENTENCE }) : toolResult(id, firstAnswer(params.arguments, DOCX)),
  })
  const lines = output()

  assert.equal(await tableImport(deps(where, waku, lines), file), true)

  assert.deepEqual(toolCalls(waku.requests), [
    { name: 'table.import', arguments: { filename: 'Board minutes.docx', size: data.length } },
    { name: 'table.import', arguments: { table: TABLE } },
  ])
  const put = waku.requests.find((r) => r.method === 'PUT')
  assert.deepEqual(put.headers, { 'content-type': DOCX })
  assert.deepEqual(lines.out, [SENTENCE])
  assert.deepEqual(lines.err, [])
})

test('the formats are .xlsx, .csv and .docx, and anything else is refused with the server\'s sentence', () => {
  assert.deepEqual([...FORMATS], ['xlsx', 'csv', 'docx'])
  assert.equal(WRONG_FORMAT, 'Waku imports .xlsx, .csv and .docx files.')
})
