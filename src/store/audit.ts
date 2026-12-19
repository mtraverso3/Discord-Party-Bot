/**
 * Per-guild audit log for admin actions, from the dashboard and from Discord.
 * Each guild keeps its most recent MAX_ENTRIES rows; older rows are trimmed on
 * insert.
 *
 * Entries written before migration 0024 only have method + path; newer ones
 * also say what happened (action, summary, target, details) with names
 * captured at the time, so they still read correctly once a party is gone.
 */

export type AuditSource = 'dashboard' | 'discord'

/** Something an entry refers to. `label` is its name at the time. */
export interface AuditRef {
  type: 'party' | 'user' | 'template' | 'admin' | 'note' | 'channel' | 'settings' | 'rules' | 'permission'
  id: string
  label?: string
  /** For parties: the history session, which outlives the (reused) party ID. */
  historyId?: number
}

/** One field that changed. Lists record what was added and removed. */
export interface AuditChange {
  field: string
  from?: unknown
  to?: unknown
  added?: string[]
  removed?: string[]
}

export interface AuditDetails {
  refs?: AuditRef[]
  changes?: AuditChange[]
  reason?: string
  count?: number
  [key: string]: unknown
}

export interface AuditEntry {
  id?: number
  ts: number
  /** Cloudflare Access email (or synthetic Discord-login email) for dashboard actions. */
  email?: string
  /** HTTP method for dashboard actions; 'COMMAND' for Discord. */
  method: string
  /** Admin API path, or the slash command for Discord ("/party clear"). */
  path: string
  source?: AuditSource
  actorId?: string
  actorName?: string
  action?: string
  summary?: string
  target?: AuditRef
  details?: AuditDetails
}

export const MAX_ENTRIES = 1000
const PAGE_DEFAULT = 200
const DETAILS_MAX = 8000

function detailsJson(details?: AuditDetails): string | null {
  if (!details || Object.keys(details).length === 0) return null
  let s = JSON.stringify(details)
  // A huge diff (say, a 500-champion banlist) shouldn't bloat the row. Keep
  // the references and drop the rest.
  if (s.length > DETAILS_MAX) s = JSON.stringify({ refs: details.refs, truncated: true })
  return s
}

export async function appendAudit(db: D1Database, guildId: string, entry: AuditEntry): Promise<void> {
  const t = entry.target
  await db.batch([
    db.prepare(`
      INSERT INTO audit_log (
        guild_id, ts, email, method, path,
        source, actor_id, actor_name, action, summary,
        target_type, target_id, target_label, history_id, details
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
    `).bind(
      guildId, entry.ts, entry.email ?? null, entry.method, entry.path,
      entry.source ?? null, entry.actorId ?? null, entry.actorName ?? null, entry.action ?? null, entry.summary ?? null,
      t?.type ?? null, t?.id ?? null, t?.label ?? null, t?.historyId ?? null, detailsJson(entry.details),
    ),
    db.prepare(`
      DELETE FROM audit_log WHERE guild_id = ?1 AND id <= (
        SELECT id FROM audit_log WHERE guild_id = ?1 ORDER BY id DESC LIMIT 1 OFFSET ?2
      )
    `).bind(guildId, MAX_ENTRIES),
  ])
}

interface AuditRow {
  id: number
  ts: number
  email: string | null
  method: string
  path: string
  source: string | null
  actor_id: string | null
  actor_name: string | null
  action: string | null
  summary: string | null
  target_type: string | null
  target_id: string | null
  target_label: string | null
  history_id: number | null
  details: string | null
}

function fromRow(r: AuditRow): AuditEntry {
  const e: AuditEntry = { id: r.id, ts: r.ts, method: r.method, path: r.path }
  if (r.email) e.email = r.email
  if (r.source) e.source = r.source as AuditSource
  if (r.actor_id) e.actorId = r.actor_id
  if (r.actor_name) e.actorName = r.actor_name
  if (r.action) e.action = r.action
  if (r.summary) e.summary = r.summary
  if (r.target_type && r.target_id) {
    e.target = { type: r.target_type as AuditRef['type'], id: r.target_id }
    if (r.target_label) e.target.label = r.target_label
    if (r.history_id != null) e.target.historyId = r.history_id
  }
  if (r.details) {
    try { e.details = JSON.parse(r.details) } catch { /* leave it out */ }
  }
  return e
}

/**
 * Newest first. `before` is an entry id to page back from; `limit` is capped
 * at PAGE_DEFAULT.
 */
export async function getAudit(
  db: D1Database, guildId: string, opts: { limit?: number; before?: number } = {},
): Promise<AuditEntry[]> {
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? PAGE_DEFAULT), 1), PAGE_DEFAULT)
  const before = opts.before != null && Number.isFinite(opts.before) ? Math.floor(opts.before) : null
  const { results } = await db.prepare(`
    SELECT id, ts, email, method, path, source, actor_id, actor_name, action, summary,
           target_type, target_id, target_label, history_id, details
    FROM audit_log
    WHERE guild_id = ?1 AND (?2 IS NULL OR id < ?2)
    ORDER BY id DESC LIMIT ?3
  `).bind(guildId, before, limit).all<AuditRow>()
  return results.map(fromRow)
}
