// Display names this server's own records already hold, so the dashboard can
// label people without a Discord call per user.

/**
 * The most relevant name D1 has for each user: their live party row, then the
 * dashboard admin list, then their latest party history event, then the audit
 * log. Users with no recorded name are left out.
 */
export async function knownNames(db: D1Database, guildId: string, userIds: string[]): Promise<Record<string, string>> {
  if (userIds.length === 0) return {}
  const ids = JSON.stringify(userIds)
  const { results } = await db.prepare(`
    SELECT user_id, name FROM (
      SELECT user_id, display_name AS name, 0 AS rank, 0 AS ts
        FROM party_members WHERE guild_id = ?1 AND user_id IN (SELECT value FROM json_each(?2))
      UNION ALL
      SELECT user_id, display_name, 1, 0
        FROM admin_users WHERE guild_id = ?1 AND user_id IN (SELECT value FROM json_each(?2))
      UNION ALL
      SELECT e.user_id, e.display_name, 2, e.ts
        FROM party_history_events e JOIN party_history h ON h.history_id = e.history_id
        WHERE h.guild_id = ?1 AND e.user_id IN (SELECT value FROM json_each(?2))
      UNION ALL
      SELECT actor_id, actor_name, 3, ts
        FROM audit_log WHERE guild_id = ?1 AND actor_id IN (SELECT value FROM json_each(?2))
    )
    WHERE name IS NOT NULL AND name <> ''
    ORDER BY rank, ts DESC
  `).bind(guildId, ids).all<{ user_id: string; name: string }>()

  const out: Record<string, string> = {}
  for (const r of results) out[r.user_id] ??= r.name
  return out
}
