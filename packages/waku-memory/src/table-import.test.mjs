// spec 118 D16, acceptance 33: `table import <file>` makes the two
// table.import calls and the PUT, and prints D16's sentence. With no saved
// key it prints "Run npx waku-memory login first." and sends nothing. A fake
// MCP endpoint and a fake upload address answer every request: nothing here
// touches a real home directory or the network.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { dispatch } from './cli.ts'
import {
  EMPTY,
  KEY_REFUSED,
  MAX_FILE_BYTES,
  NO_KEY,
  TABLES_OFF,
  TOO_LARGE,
  WRONG_FORMAT,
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

function firstAnswer(size, contentType = XLSX) {
  return {
    table: TABLE,
    state: 'uploading',
    upload_url: UPLOAD_URL,
    upload_headers: { 'Content-Type': contentType },
    expires_at: '2026-12-16T10:15:00+00:00',
    command: `curl -sS --fail -X PUT -H 'Content-Type: ${contentType}' --upload-file 'x' '${UPLOAD_URL}'`,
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
    const record = { url: String(url), method: init.method ?? 'GET', headers, body: init.body }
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
  return { configDir: where.configDir, home: where.root, cwd: where.downloads, fetchImpl: waku.fetchImpl, log: lines.log, error: lines.error }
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
      params.arguments.table ? toolResult(id, { table: TABLE, state: 'reading', link: LINK, message: SENTENCE }) : toolResult(id, firstAnswer(data.length, 'text/csv')),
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
      params.arguments.table ? toolResult(id, { table: TABLE, state: 'reading', link: LINK, message: SENTENCE }) : toolResult(id, firstAnswer(params.arguments.size)),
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
      params.arguments.table ? toolResult(id, { table: TABLE, state: 'reading', link: LINK, message: SENTENCE }) : toolResult(id, firstAnswer(params.arguments.size, 'text/csv')),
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
    tool: (params, id) => toolResult(id, firstAnswer(params.arguments.size, 'text/csv')),
    put: () => new Response('<Error>SignatureDoesNotMatch</Error>', { status: 403 }),
  })
  const lines = output()

  assert.equal(await tableImport(deps(where, waku, lines), file), false)
  assert.deepEqual(lines.err, ['The upload of LinkedIn investors.csv failed with status 403.'])
  assert.equal(toolCalls(waku.requests).length, 1)
})

test('a second call that fails the table prints the server sentence', async () => {
  const where = place()
  const file = join(where.downloads, 'LinkedIn investors.csv')
  writeFileSync(file, fixtureCsv())
  const mismatch = 'The file that arrived does not match the size declared.'
  const waku = fakeWaku({
    tool: (params, id) =>
      params.arguments.table ? toolResult(id, { table: TABLE, state: 'failed', message: mismatch }) : toolResult(id, firstAnswer(params.arguments.size, 'text/csv')),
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
      params.arguments.table ? sse(id, { table: TABLE, state: 'reading', link: LINK, message: SENTENCE }) : sse(id, firstAnswer(params.arguments.size, 'text/csv')),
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
  const waku = fakeWaku({
    tool: (params, id) =>
      params.arguments.table ? toolResult(id, { table: TABLE, state: 'reading', link: LINK, message: SENTENCE }) : toolResult(id, firstAnswer(params.arguments.size, 'text/csv')),
  })
  const lines = output()
  assert.equal(await tableImport({ ...deps(where, waku, lines), cwd: '/elsewhere' }, '~/Downloads/LinkedIn investors.csv'), true)
  assert.equal(toolCalls(waku.requests)[0].arguments.filename, 'LinkedIn investors.csv')
})

test('refusalSentence prints the server sentence and nothing else', () => {
  assert.equal(
    refusalSentence(JSON.stringify({ code: 'table_not_arrived', message: 'The file has not arrived. Run the upload command, then call table.import again.' })),
    'The file has not arrived. Run the upload command, then call table.import again.',
  )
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
  const cli = readFileSync(new URL('./cli.ts', import.meta.url), 'utf8')
  assert.ok(cli.includes('npx waku-memory table import <file>'))
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  assert.ok(readme.includes('npx waku-memory table import <file>'))
})
