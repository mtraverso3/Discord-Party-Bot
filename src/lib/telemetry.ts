import * as workers from 'cloudflare:workers'

// Logging and tracing helpers. Workers exports every console call and every
// trace span to Workers Observability and on to Dash0 (see wrangler.toml), so
// what we write here is what shows up there.
//
// Logs are one object per line: a short constant `message` that reads like a
// sentence and groups well, plus the IDs as separate fields (guildId, partyId,
// userId, ...) so they can be filtered on. Don't build IDs into the message.

type Attr = string | number | boolean | undefined

/** The subset of the Workers custom-spans API we use. Older runtimes (and the
 *  test pool) may lack some of it, so every call is optional. */
interface SpanLike {
  setAttribute?(key: string, value: string | number | boolean): unknown
  setAttributes?(attrs: Record<string, Attr>): unknown
  recordException?(e: unknown): void
  setStatus?(status: { code: 'unset' | 'ok' | 'error'; message?: string }): unknown
  updateName?(name: string): unknown
}
interface TracingLike {
  enterSpan?<T>(name: string, cb: (span: SpanLike) => T): T
  getActiveSpan?(): SpanLike | undefined
}

const tracing = (workers as unknown as { tracing?: TracingLike }).tracing

function active(): SpanLike | undefined {
  try { return tracing?.getActiveSpan?.() } catch { return undefined }
}

/** Set attributes on the active span (the invocation's root span when no
 *  custom span is open). Undefined values are skipped. */
export function annotate(attrs: Record<string, Attr>): void {
  const span = active()
  if (!span) return
  try {
    if (span.setAttributes) { span.setAttributes(attrs); return }
    for (const [k, v] of Object.entries(attrs)) if (v !== undefined) span.setAttribute?.(k, v)
  } catch { /* tracing must never break the request */ }
}

/** Rename the active span, e.g. the root `POST` span to `interaction party create`. */
export function nameSpan(name: string): void {
  try { active()?.updateName?.(name) } catch { /* ignore */ }
}

/** Mark the active span as failed and attach the exception, so it counts in
 *  Dash0's error rate even when the code catches the error and carries on. */
export function failSpan(error: unknown, message?: string): void {
  const span = active()
  if (!span) return
  try {
    span.recordException?.(error instanceof Error ? error : String(error))
    span.setStatus?.({ code: 'error', message: message ?? errorMessage(error) })
  } catch { /* ignore */ }
}

/** Run `fn` inside a named child span. A throw marks the span failed and is
 *  rethrown unchanged. Without tracing it just runs `fn`. */
export async function withSpan<T>(name: string, attrs: Record<string, Attr>, fn: () => Promise<T>): Promise<T> {
  if (!tracing?.enterSpan) return fn()
  return tracing.enterSpan(name, async span => {
    try { span.setAttributes?.(attrs) } catch { /* ignore */ }
    try {
      return await fn()
    } catch (e) {
      try {
        span.recordException?.(e instanceof Error ? e : String(e))
        span.setStatus?.({ code: 'error', message: errorMessage(e) })
      } catch { /* ignore */ }
      throw e
    }
  })
}

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message
  return typeof e === 'string' ? e : JSON.stringify(e)
}

/** An Error as plain fields; console would otherwise print `{}` or lose the stack. */
export function serializeError(e: unknown): Record<string, string> {
  if (e instanceof Error) {
    return { name: e.name, message: e.message, ...(e.stack ? { stack: e.stack.slice(0, 2000) } : {}) }
  }
  return { message: errorMessage(e) }
}

type Fields = Record<string, unknown>

function emit(level: 'debug' | 'info' | 'warn' | 'error', message: string, fields?: Fields): void {
  const out: Fields = { message }
  for (const [k, v] of Object.entries(fields ?? {})) {
    if (v === undefined) continue
    out[k] = k === 'error' ? serializeError(v) : v
  }
  console[level](out)
}

export const log = {
  debug: (message: string, fields?: Fields) => emit('debug', message, fields),
  info: (message: string, fields?: Fields) => emit('info', message, fields),
  /** A handled problem. An `error` field is serialized with its stack. */
  warn: (message: string, fields?: Fields) => emit('warn', message, fields),
  /** A failure. Also marks the active span failed, so it shows as an error trace. */
  error: (message: string, fields?: Fields) => {
    emit('error', message, fields)
    failSpan(fields?.error ?? message, message)
  },
}

/** Collapse IDs in a path so routes group in Dash0: Discord snowflakes become
 *  `:id` and 6-character party codes become `:party`. */
export function routeOf(path: string): string {
  return path
    .split('/')
    .map(seg => (/^\d{15,22}$/.test(seg) ? ':id' : /^[A-Z0-9]{6}$/.test(seg) ? ':party' : seg))
    .join('/')
}
