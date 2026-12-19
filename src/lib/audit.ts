import { appendAudit, type AuditDetails, type AuditEntry, type AuditRef } from '../store/audit'
import { log } from './telemetry'

/** What happened, in the shape every audit writer fills in. */
export interface AuditDescription {
  action: string
  summary: string
  target?: AuditRef
  details?: AuditDetails
}

/**
 * Write one audit entry and its matching log line. Never throws: a failed
 * audit write must not fail the action it describes, but it is logged.
 */
export async function recordAudit(db: D1Database, guildId: string, entry: AuditEntry): Promise<void> {
  log.info('admin action', {
    guildId,
    source: entry.source,
    action: entry.action ?? `${entry.method} ${entry.path}`,
    actorId: entry.actorId,
    targetType: entry.target?.type,
    targetId: entry.target?.id,
    historyId: entry.target?.historyId,
    summary: entry.summary,
  })
  try {
    await appendAudit(db, guildId, entry)
  } catch (e) {
    log.warn('audit append failed', { guildId, action: entry.action, error: e })
  }
}

/** `"Friday ARAM"` style label for a sentence, or the fallback when unnamed. */
export function quoted(label: string | undefined, fallback: string): string {
  const s = (label ?? '').trim()
  return s ? `"${s}"` : fallback
}

export function partyRef(party: { id: string; name: string }, historyId?: number | null): AuditRef {
  const ref: AuditRef = { type: 'party', id: party.id, label: party.name }
  if (historyId != null) ref.historyId = historyId
  return ref
}

export function userRef(id: string, label?: string | null): AuditRef {
  return label ? { type: 'user', id, label } : { type: 'user', id }
}

/** Shared by the dashboard and the Discord rules commands. */
export function describeRulesMember(
  kind: 'approve' | 'revoke' | 'reset', target: AuditRef, reason?: string,
): AuditDescription {
  const who = target.label ?? target.id
  const summary = kind === 'approve'
    ? `Approved ${who} without the rules check`
    : kind === 'revoke'
      ? `Revoked ${who}'s rules approval`
      : `Asked ${who} to retake the rules check`
  return { action: `rules.${kind}`, summary, target, details: reason ? { reason } : undefined }
}
