// Per-server permission audiences and grants. See src/lib/permissions.ts for
// the catalogue and how a check is answered.

import {
  type Grant, type PermissionKey, type PermissionState,
  defaultState, isPermissionKey, PERMISSION_KEYS, sanitizeState,
} from '../lib/permissions'

/** Every permission's state for a server; defaults fill what was never set. */
export async function getGuildPermissions(db: D1Database, guildId: string): Promise<Record<PermissionKey, PermissionState>> {
  const [audiences, grants] = await db.batch([
    db.prepare('SELECT permission, audience FROM permission_audience WHERE guild_id = ?1').bind(guildId),
    db.prepare(`
      SELECT permission, subject_type, subject_id FROM permission_grants
      WHERE guild_id = ?1 ORDER BY added_at, rowid
    `).bind(guildId),
  ])

  const raw = new Map<PermissionKey, { audience: string; grants: Grant[] }>()
  for (const r of audiences!.results as { permission: string; audience: string }[]) {
    if (isPermissionKey(r.permission)) raw.set(r.permission, { audience: r.audience, grants: [] })
  }
  for (const r of grants!.results as { permission: string; subject_type: string; subject_id: string }[]) {
    // Grants only count for a permission the server has configured.
    const entry = isPermissionKey(r.permission) ? raw.get(r.permission) : undefined
    entry?.grants.push({ type: r.subject_type as Grant['type'], id: r.subject_id })
  }

  const out = {} as Record<PermissionKey, PermissionState>
  for (const key of PERMISSION_KEYS) {
    const stored = raw.get(key)
    out[key] = stored ? sanitizeState(key, stored) : defaultState(key)
  }
  return out
}

/** Replace one permission's audience and grants for a server. */
export async function setGuildPermission(
  db: D1Database, guildId: string, key: PermissionKey, state: PermissionState, addedBy: string | null,
): Promise<PermissionState> {
  const clean = sanitizeState(key, state)
  const now = Date.now()
  await db.batch([
    db.prepare(`
      INSERT INTO permission_audience (guild_id, permission, audience) VALUES (?1, ?2, ?3)
      ON CONFLICT (guild_id, permission) DO UPDATE SET audience = ?3
    `).bind(guildId, key, clean.audience),
    // Keep rows (and their added_by/added_at) for grants that stay.
    db.prepare(`
      DELETE FROM permission_grants
      WHERE guild_id = ?1 AND permission = ?2
        AND subject_type || ':' || subject_id NOT IN (SELECT value FROM json_each(?3))
    `).bind(guildId, key, JSON.stringify(clean.grants.map(g => `${g.type}:${g.id}`))),
    ...clean.grants.map(g => db.prepare(`
      INSERT OR IGNORE INTO permission_grants (guild_id, permission, subject_type, subject_id, added_by, added_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6)
    `).bind(guildId, key, g.type, g.id, addedBy, now)),
  ])
  return clean
}
