// `table import <file>` (spec 118 D16, task A14): sends an .xlsx, .csv or
// .docx file to Waku as a draft table. Each table of a Word file becomes a
// part to choose on the console, as each sheet of a workbook does (C3). The command makes the same MCP calls any
// agent makes, and adds no route:
//
//   1. table.import with `filename` and `size` answers an upload address,
//      the headers it was signed for, and the table's id;
//   2. a PUT of the file to that address, with exactly those headers and no
//      Authorization header (the address carries its own signature);
//   3. table.import with `table` says that the file arrived, and answers the
//      console link and D16's sentence, which this command prints.
//
// Every import ends as a draft. Only the owner confirms it, on the console,
// so this command never chooses hidden columns and never shares anything.
//
// The key is the one `login` saved in ~/.waku-memory/config.json. It goes
// only into the Authorization header of the MCP requests. The upload address
// is a credential for 15 minutes. No line this command prints holds either:
// a fetch error can quote a header value or a URL, so the command prints a
// fixed sentence and at most the error's code (requestFailure), never the
// error's own text. Text from the server is cut to 500 characters with its
// control characters removed (printable).

import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'

import { sanitizeKey, urlPair } from './capture.ts'
import { SHIM_VERSION } from './hook.ts'
import { requestFailure } from './request-failure.ts'
import { readConfig } from './setup-list.ts'
import { KEY_REFUSED } from './setup-restore.ts'

export { KEY_REFUSED }

// D2's limits, and the server's own sentences for them (waku_domain.tables).
export const MAX_FILE_BYTES = 10 * 1024 * 1024
export const FORMATS = ['xlsx', 'csv', 'docx'] as const

export const NO_KEY = 'Run npx waku-memory login first.'
export const WRONG_FORMAT = 'Waku imports .xlsx, .csv and .docx files.'
export const TOO_LARGE = 'This file is over 10 MB. Waku imports files up to 10 MB.'
export const EMPTY = 'This file is empty. Waku imports a file that holds at least one row.'
export const BAD_KEY =
  'The saved key holds characters that a Waku key never holds. Run "npx -y waku-memory login", then try again.'
export const TABLES_OFF = 'Waku has not turned on tables for this account yet.'
export const UNREADABLE = 'Waku sent an answer that this command cannot read.'
export const NOT_RECEIVED = 'Waku did not receive the file. Run this command again.'
export function linkSentence(name: string): string {
  return `${printable(name)} is a link to a file that is not an .xlsx, .csv or .docx file.`
}

// The longest server text this command prints, and the most of a response
// body it reads.
export const PRINT_CHARS = 500
export const BODY_BYTES = 1024 * 1024

// Each MCP request waits this long. The PUT of up to 10 MB waits longer.
export const MCP_TIMEOUT_MS = 60_000
export const PUT_TIMEOUT_MS = 300_000

// The handshake revision every MCP server since 2025 accepts. The server
// answers the revision it speaks, and later requests carry that one.
const PROTOCOL_VERSION = '2025-06-18'
// A name that maps to no harness on the server (harness_from_client_name):
// a person or any agent can run this command, so the call log says "other".
const CLIENT_INFO = { name: 'table-import-command', version: SHIM_VERSION }

export type TableImportDeps = {
  configDir: string // ~/.waku-memory: config.json holds { url, key }
  home: string // for a path that starts with "~/", which a quoted path keeps
  cwd: string
  platform: NodeJS.Platform // "~\" is a home path on Windows only
  fetchImpl: typeof fetch
  log: (line: string) => void // real: console.log
  error: (line: string) => void // real: console.error
  timeouts?: { mcp: number; put: number } // tests shorten them
}

// A failure whose text is a sentence for the person.
class Refused extends Error {}

// A request that got no usable answer: no connection, a timeout, a 5xx or a
// body this command cannot read. After the PUT, such a failure of the last
// call does not mean the import failed (tableImport's comment).
class Unanswered extends Refused {}

function formatOf(name: string): string | null {
  const lower = name.trim().toLowerCase()
  return FORMATS.find((kind) => lower.endsWith(`.${kind}`)) ?? null
}

// A quoted "~/Downloads/x.xlsx" reaches argv with its "~" unexpanded.
export function resolvePath(raw: string, home: string, cwd: string, platform: NodeJS.Platform = process.platform): string {
  if (raw === '~') return home
  if (raw.startsWith('~/') || (platform === 'win32' && raw.startsWith('~\\'))) return join(home, raw.slice(2))
  return isAbsolute(raw) ? raw : resolve(cwd, raw)
}

// Server text as one printable line: escape sequences and the other C0 and
// C1 control characters removed, and at most PRINT_CHARS characters.
export function printable(text: string): string {
  const cleaned = text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x9b[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)?/g, '')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim()
  const chars = [...cleaned]
  return chars.length > PRINT_CHARS ? `${chars.slice(0, PRINT_CHARS).join('')}…` : cleaned
}

// At most `limit` bytes of the body, as text. A body still arriving when the
// request's timeout ends it is 'timeout', not unreadable, so the person
// reads that Waku did not answer in time.
type Body = { text: string } | 'too-large' | 'timeout' | 'failed'

async function readCapped(res: Response, limit: number): Promise<Body> {
  if (res.body === null) return { text: '' }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      total += value.byteLength
      if (total > limit) {
        await reader.cancel().catch(() => {})
        return 'too-large'
      }
    }
  } catch (err) {
    return requestFailure(err) === ' (no answer in time)' ? 'timeout' : 'failed'
  }
  return { text: Buffer.concat(chunks).toString('utf8') }
}

type ToolAnswer = { ok: true; value: Record<string, unknown> } | { ok: false; text: string }

// The few requests of one MCP session over Streamable HTTP: initialize,
// notifications/initialized, tools/call, and a DELETE that ends the session.
class McpSession {
  private readonly endpoint: string
  private readonly key: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private sessionId: string | undefined
  private protocol: string | undefined // set once initialize answered
  private nextId = 1

  // Plain fields, not parameter properties: the tests run this file under
  // Node's type stripping, which has no parameter properties.
  constructor(endpoint: string, key: string, fetchImpl: typeof fetch, timeoutMs: number) {
    this.endpoint = endpoint
    this.key = key
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${this.key}`,
      ...(this.protocol !== undefined && { 'mcp-protocol-version': this.protocol }),
      ...(this.sessionId !== undefined && { 'mcp-session-id': this.sessionId }),
    }
  }

  private async post(body: Record<string, unknown>): Promise<Response> {
    let res: Response
    try {
      res = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (err) {
      throw new Unanswered(`This command could not reach Waku${requestFailure(err)}.`)
    }
    if (res.status === 401) throw new Refused(KEY_REFUSED)
    if (res.status >= 500) throw new Unanswered(`Waku answered with status ${res.status}.`)
    if (!res.ok) throw new Refused(`Waku answered with status ${res.status}.`)
    return res
  }

  private async request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++
    const res = await this.post({ jsonrpc: '2.0', id, method, params })
    if (method === 'initialize') this.sessionId = res.headers.get('mcp-session-id') ?? undefined
    const message = await readMessage(res, id)
    if (message === 'timeout') throw new Unanswered('This command could not reach Waku (no answer in time).')
    if (message === null) throw new Unanswered(UNREADABLE)
    const error = message.error as { message?: unknown } | undefined
    if (error !== undefined) {
      const reason = typeof error.message === 'string' ? printable(error.message) : ''
      throw new Refused(reason ? `Waku refused the request (${reason}).` : 'Waku refused the request and gave no reason.')
    }
    const result = message.result
    if (result === null || typeof result !== 'object' || Array.isArray(result)) throw new Unanswered(UNREADABLE)
    return result as Record<string, unknown>
  }

  async open(): Promise<void> {
    const result = await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    })
    this.protocol = typeof result.protocolVersion === 'string' ? result.protocolVersion : PROTOCOL_VERSION
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' })
  }

  async call(name: string, args: Record<string, unknown>): Promise<ToolAnswer> {
    const result = await this.request('tools/call', { name, arguments: args })
    const content = Array.isArray(result.content) ? (result.content as unknown[]) : []
    const text = content
      .map((part) => (part !== null && typeof part === 'object' ? (part as { text?: unknown }).text : undefined))
      .filter((part): part is string => typeof part === 'string')
      .join('\n')
    if (result.isError === true) return { ok: false, text }
    const structured = result.structuredContent
    if (structured !== null && typeof structured === 'object' && !Array.isArray(structured)) {
      return { ok: true, value: structured as Record<string, unknown> }
    }
    try {
      const parsed: unknown = JSON.parse(text)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ok: true, value: parsed as Record<string, unknown> }
      }
    } catch {
      // Falls through to the refusal below.
    }
    throw new Unanswered(UNREADABLE)
  }

  async close(): Promise<void> {
    if (this.sessionId === undefined) return
    try {
      await this.fetchImpl(this.endpoint, {
        method: 'DELETE',
        headers: this.headers(),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch {
      // The server ends an idle session by itself.
    }
  }
}

// The JSON-RPC answer with this id, from a JSON body or from the data lines
// of an event stream. null when neither holds it, or the body is over
// BODY_BYTES; 'timeout' when the body stopped at the request's timeout.
async function readMessage(res: Response, id: number): Promise<Record<string, unknown> | 'timeout' | null> {
  const read = await readCapped(res, BODY_BYTES)
  if (read === 'timeout') return 'timeout'
  if (typeof read === 'string') return null
  const body = read.text
  const candidates: string[] = (res.headers.get('content-type') ?? '').includes('text/event-stream')
    ? body
        .split(/\r?\n\r?\n/)
        .map((event) =>
          event
            .split(/\r?\n/)
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n'),
        )
        .filter(Boolean)
    : [body]
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate)
      for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
        if (message !== null && typeof message === 'object' && (message as { id?: unknown }).id === id) {
          return message as Record<string, unknown>
        }
      }
    } catch {
      // Not JSON; the next event may be.
    }
  }
  return null
}

// The server's own sentence for a refused call. A table refusal is JSON
// with `code` and `message`. A person whom WAKU_TABLES does not reach gets
// the server's text for a tool it does not answer, which names no reason.
export function refusalSentence(text: string): string {
  try {
    const parsed = JSON.parse(text) as { code?: unknown; message?: unknown }
    if (parsed !== null && typeof parsed === 'object') {
      // The server's sentence tells an agent to call table.import again;
      // a person runs this command again instead.
      if (parsed.code === 'table_not_arrived') return NOT_RECEIVED
      if (typeof parsed.message === 'string' && printable(parsed.message) !== '') return printable(parsed.message)
    }
  } catch {
    // Plain text.
  }
  const plain = printable(text)
  if (plain === 'unknown tool: table.import' || plain === 'missing required argument: table.import') return TABLES_OFF
  if (plain === 'not found') return 'Waku did not find this table.'
  return plain === '' ? 'Waku refused the import and gave no reason.' : `Waku refused the import (${plain}).`
}

function stringRecord(value: unknown): Record<string, string> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const entries = Object.entries(value as Record<string, unknown>)
  return entries.every(([, v]) => typeof v === 'string') ? (Object.fromEntries(entries) as Record<string, string>) : null
}

function httpsUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  try {
    return new URL(value).protocol === 'https:' ? value : null
  } catch {
    return null
  }
}

// The file's real path and its bytes, or one sentence on why this command
// will not send it. The checks run on the real path, so a link named .csv
// to some other file is refused.
function readLocalFile(path: string): { real: string; data: Buffer } {
  const shown = printable(path)
  let real: string
  let size: number
  try {
    real = realpathSync(path)
  } catch {
    throw new Refused(`No file exists at ${shown}.`)
  }
  if (formatOf(basename(real)) === null) {
    // A link named .csv to a file of another type says what it is.
    let link = false
    try {
      link = lstatSync(path).isSymbolicLink()
    } catch {
      // realpathSync found it, so this does not happen.
    }
    if (link && formatOf(basename(path)) !== null) throw new Refused(linkSentence(basename(path)))
    throw new Refused(WRONG_FORMAT)
  }
  try {
    const stat = statSync(real)
    if (!stat.isFile()) throw new Refused(`No file exists at ${shown}.`)
    size = stat.size
  } catch (err) {
    if (err instanceof Refused) throw err
    throw new Refused(`No file exists at ${shown}.`)
  }
  if (size > MAX_FILE_BYTES) throw new Refused(TOO_LARGE)
  if (size === 0) throw new Refused(EMPTY)
  let data: Buffer
  try {
    data = readFileSync(real)
  } catch (err) {
    throw new Refused(`This command could not read ${shown}${requestFailure(err)}.`)
  }
  if (data.length > MAX_FILE_BYTES) throw new Refused(TOO_LARGE)
  if (data.length === 0) throw new Refused(EMPTY)
  return { real, data }
}

// Returns true when Waku has the file. The draft then waits for its owner.
export async function tableImport(deps: TableImportDeps, file: string): Promise<boolean> {
  const config = readConfig(deps.configDir)
  if (!config) {
    deps.error(NO_KEY)
    return false
  }
  // capture.ts's rule for a pasted key: whitespace at either end is
  // dropped, and any other character outside printable ASCII refuses the
  // key before it goes into a header, where Node's error would quote it.
  const { key, interior } = sanitizeKey(config.key)
  if (key === '' || interior > 0) {
    deps.error(BAD_KEY)
    return false
  }
  let local: { real: string; data: Buffer }
  try {
    local = readLocalFile(resolvePath(file, deps.home, deps.cwd, deps.platform))
  } catch (err) {
    deps.error(err instanceof Refused ? err.message : `This command could not read ${printable(file)}.`)
    return false
  }
  const { data } = local
  const filename = basename(local.real)
  const shownName = printable(filename)
  const timeouts = deps.timeouts ?? { mcp: MCP_TIMEOUT_MS, put: PUT_TIMEOUT_MS }

  const session = new McpSession(urlPair(config.url).mcpUrl, key, deps.fetchImpl, timeouts.mcp)
  let uploaded = false
  try {
    await session.open()
    const first = await session.call('table.import', { filename, size: data.length })
    if (!first.ok) throw new Refused(refusalSentence(first.text))
    const table = first.value.table
    const uploadUrl = httpsUrl(first.value.upload_url)
    const headers = stringRecord(first.value.upload_headers)
    if (typeof table !== 'string' || uploadUrl === null || headers === null) throw new Refused(UNREADABLE)

    let put: Response
    try {
      put = await deps.fetchImpl(uploadUrl, {
        method: 'PUT',
        headers,
        body: new Uint8Array(data),
        redirect: 'error',
        signal: AbortSignal.timeout(timeouts.put),
      })
    } catch (err) {
      throw new Refused(`This command could not send ${shownName} to Waku${requestFailure(err)}.`)
    }
    if (!put.ok) throw new Refused(`This command could not send ${shownName} to Waku (status ${put.status}).`)
    uploaded = true

    const second = await session.call('table.import', { table })
    if (!second.ok) throw new Refused(refusalSentence(second.text))
    const { state, message, link } = second.value
    if (state === 'failed') {
      throw new Refused(typeof message === 'string' && printable(message) !== '' ? printable(message) : 'Waku could not read this file.')
    }
    if (typeof message !== 'string' && typeof link !== 'string') throw new Unanswered(UNREADABLE)
    const sentence = typeof message === 'string' ? printable(message) : ''
    const shownLink = typeof link === 'string' ? printable(link) : ''
    if (sentence !== '') deps.log(sentence)
    if (shownLink !== '' && !sentence.includes(shownLink)) deps.log(shownLink)
    return true
  } catch (err) {
    // D16: the worker's sweep, once a minute, reads each uploaded file
    // whose address expired, 15 minutes after the first call, even when
    // nobody makes the last call. So after a PUT that Waku accepted, an
    // unanswered last call still ends in a draft within about 16 minutes,
    // and the person learns where to find it.
    if (uploaded && err instanceof Unanswered) {
      deps.log(`Waku has ${shownName}. Waku starts to read it within 20 minutes.`)
      deps.log('The draft then shows on Pending reviews on the Waku console.')
      return true
    }
    deps.error(err instanceof Refused ? err.message : `This command could not send ${shownName} to Waku${requestFailure(err)}.`)
    return false
  } finally {
    await session.close()
  }
}
