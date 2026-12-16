// What a failed request may print: the error's code, never its message.
// A fetch error's message can quote a header value it refused, such as
// "Bearer <key>", or a URL it could not parse, such as a signed upload
// address. So every command and hook that sends the saved key prints this
// instead of the error: " (ECONNREFUSED)", " (no answer in time)" or "".
export function requestFailure(err: unknown): string {
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) return ' (no answer in time)'
  const code = (err as { cause?: { code?: unknown }; code?: unknown } | null)?.cause?.code ?? (err as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,39}$/.test(code) ? ` (${code})` : ''
}
