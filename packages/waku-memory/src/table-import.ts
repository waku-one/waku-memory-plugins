// `table import <file>` (spec 118 D16, task A14): sends an .xlsx or .csv
// file to Waku as a draft table. The command makes the same MCP calls any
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
// only into the Authorization header of the MCP requests, and no line this
// command prints holds it. The upload address is a credential for 15
// minutes, so no line prints it either.

import { readFileSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'

import { readConfig } from './setup-list.ts'

// D2's limits, and the server's own sentences for them (waku_domain.tables).
export const MAX_FILE_BYTES = 10 * 1024 * 1024
export const FORMATS = ['xlsx', 'csv'] as const

export const NO_KEY = 'Run npx waku-memory login first.'
export const WRONG_FORMAT = 'Waku imports .xlsx and .csv files.'
export const TOO_LARGE = 'This file is over 10 MB. Waku imports files up to 10 MB.'
export const EMPTY = 'This file is empty. Waku imports a file that holds at least one row.'
export const KEY_REFUSED = 'Waku did not accept the saved key. Run npx waku-memory login, then run this command again.'
export const TABLES_OFF = 'Waku has not turned on tables for this account yet.'
export const UNREADABLE = 'Waku sent an answer that this command cannot read.'

// The handshake revision every MCP server since 2025 accepts. The server
// answers the revision it speaks, and later requests carry that one.
const PROTOCOL_VERSION = '2025-06-18'
// A name that maps to no harness on the server (harness_from_client_name):
// a person or any agent can run this command, so the call log says "other".
const CLIENT_INFO = { name: 'table-import-command', version: '1' }

export type TableImportDeps = {
  configDir: string // ~/.waku-memory: config.json holds { url, key }
  home: string // for a path that starts with "~/", which a quoted path keeps
  cwd: string
  fetchImpl: typeof fetch
  log: (line: string) => void // real: console.log
  error: (line: string) => void // real: console.error
}

// A failure whose text is a sentence for the person.
class Refused extends Error {}

function formatOf(name: string): string | null {
  const lower = name.trim().toLowerCase()
  return FORMATS.find((kind) => lower.endsWith(`.${kind}`)) ?? null
}

// A quoted "~/Downloads/x.xlsx" reaches argv with its "~" unexpanded.
export function resolvePath(raw: string, home: string, cwd: string): string {
  if (raw === '~') return home
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(home, raw.slice(2))
  return isAbsolute(raw) ? raw : resolve(cwd, raw)
}

function detail(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

type ToolAnswer = { ok: true; value: Record<string, unknown> } | { ok: false; text: string }

// The few requests of one MCP session over Streamable HTTP: initialize,
// notifications/initialized, tools/call, and a DELETE that ends the session.
class McpSession {
  private readonly endpoint: string
  private readonly key: string
  private readonly fetchImpl: typeof fetch
  private sessionId: string | undefined
  private protocol = PROTOCOL_VERSION
  private nextId = 1

  // Plain fields, not parameter properties: the tests run this file under
  // Node's type stripping, which has no parameter properties.
  constructor(endpoint: string, key: string, fetchImpl: typeof fetch) {
    this.endpoint = endpoint
    this.key = key
    this.fetchImpl = fetchImpl
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${this.key}`,
      ...(this.sessionId !== undefined && { 'mcp-session-id': this.sessionId, 'mcp-protocol-version': this.protocol }),
    }
  }

  private async post(body: Record<string, unknown>): Promise<Response> {
    let res: Response
    try {
      res = await this.fetchImpl(this.endpoint, { method: 'POST', headers: this.headers(), body: JSON.stringify(body) })
    } catch (err) {
      throw new Refused(`This command could not reach Waku (${detail(err)}).`)
    }
    if (res.status === 401) throw new Refused(KEY_REFUSED)
    if (!res.ok) throw new Refused(`Waku answered with status ${res.status}.`)
    return res
  }

  private async request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++
    const res = await this.post({ jsonrpc: '2.0', id, method, params })
    if (method === 'initialize') this.sessionId = res.headers.get('mcp-session-id') ?? undefined
    const message = await readMessage(res, id)
    if (message === null) throw new Refused(UNREADABLE)
    const error = message.error as { message?: unknown } | undefined
    if (error !== undefined) {
      throw new Refused(`Waku refused the request (${typeof error.message === 'string' ? error.message : 'no reason given'}).`)
    }
    const result = message.result
    if (result === null || typeof result !== 'object' || Array.isArray(result)) throw new Refused(UNREADABLE)
    return result as Record<string, unknown>
  }

  async open(): Promise<void> {
    const result = await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    })
    if (typeof result.protocolVersion === 'string') this.protocol = result.protocolVersion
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
    throw new Refused(UNREADABLE)
  }

  async close(): Promise<void> {
    if (this.sessionId === undefined) return
    try {
      await this.fetchImpl(this.endpoint, { method: 'DELETE', headers: this.headers() })
    } catch {
      // The server ends an idle session by itself.
    }
  }
}

// The JSON-RPC answer with this id, from a JSON body or from the data lines
// of an event stream. null when neither holds it.
async function readMessage(res: Response, id: number): Promise<Record<string, unknown> | null> {
  let body: string
  try {
    body = await res.text()
  } catch {
    return null
  }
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
    const parsed = JSON.parse(text) as { message?: unknown }
    if (parsed !== null && typeof parsed === 'object' && typeof parsed.message === 'string') return parsed.message
  } catch {
    // Plain text.
  }
  if (text === 'unknown tool: table.import' || text === 'missing required argument: table.import') return TABLES_OFF
  if (text === 'not found') return 'Waku did not find this table.'
  return text.trim() === '' ? 'Waku refused the import and gave no reason.' : `Waku refused the import (${text.trim()}).`
}

function stringRecord(value: unknown): Record<string, string> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const entries = Object.entries(value as Record<string, unknown>)
  return entries.every(([, v]) => typeof v === 'string') ? (Object.fromEntries(entries) as Record<string, string>) : null
}

// Reads the file, or says in one sentence why this command will not send it.
function readLocalFile(path: string): Buffer {
  const name = basename(path)
  if (formatOf(name) === null) throw new Refused(WRONG_FORMAT)
  let size: number
  try {
    const stat = statSync(path)
    if (!stat.isFile()) throw new Refused(`No file exists at ${path}.`)
    size = stat.size
  } catch (err) {
    if (err instanceof Refused) throw err
    throw new Refused(`No file exists at ${path}.`)
  }
  if (size > MAX_FILE_BYTES) throw new Refused(TOO_LARGE)
  if (size === 0) throw new Refused(EMPTY)
  let data: Buffer
  try {
    data = readFileSync(path)
  } catch (err) {
    throw new Refused(`This command could not read ${path} (${detail(err)}).`)
  }
  if (data.length > MAX_FILE_BYTES) throw new Refused(TOO_LARGE)
  if (data.length === 0) throw new Refused(EMPTY)
  return data
}

// Returns true when Waku has the file and the draft is waiting for its owner.
export async function tableImport(deps: TableImportDeps, file: string): Promise<boolean> {
  const config = readConfig(deps.configDir)
  if (!config) {
    deps.error(NO_KEY)
    return false
  }
  const path = resolvePath(file, deps.home, deps.cwd)
  const filename = basename(path)
  let data: Buffer
  try {
    data = readLocalFile(path)
  } catch (err) {
    deps.error(err instanceof Refused ? err.message : detail(err))
    return false
  }

  const session = new McpSession(`${config.url.replace(/\/+$/, '')}/mcp`, config.key, deps.fetchImpl)
  try {
    await session.open()
    const first = await session.call('table.import', { filename, size: data.length })
    if (!first.ok) throw new Refused(refusalSentence(first.text))
    const table = first.value.table
    const uploadUrl = first.value.upload_url
    const headers = stringRecord(first.value.upload_headers)
    if (typeof table !== 'string' || typeof uploadUrl !== 'string' || headers === null) throw new Refused(UNREADABLE)

    let put: Response
    try {
      put = await deps.fetchImpl(uploadUrl, { method: 'PUT', headers, body: new Uint8Array(data) })
    } catch (err) {
      throw new Refused(`The upload of ${filename} failed (${detail(err)}).`)
    }
    if (!put.ok) throw new Refused(`The upload of ${filename} failed with status ${put.status}.`)

    const second = await session.call('table.import', { table })
    if (!second.ok) throw new Refused(refusalSentence(second.text))
    const { state, message, link } = second.value
    if (state === 'failed') throw new Refused(typeof message === 'string' ? message : 'Waku could not read this file.')
    if (typeof message !== 'string' && typeof link !== 'string') throw new Refused(UNREADABLE)
    if (typeof message === 'string') deps.log(message)
    if (typeof link === 'string' && !(typeof message === 'string' && message.includes(link))) deps.log(link)
    return true
  } catch (err) {
    deps.error(err instanceof Refused ? err.message : `The import stopped (${detail(err)}).`)
    return false
  } finally {
    await session.close()
  }
}
