import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { getGuildPermissions } from '../src/store/permissions'
import type { PermissionKey, PermissionState } from '../src/lib/permissions'

// Re-runs migration 0023's data copy over guild_settings rows written in the
// old shape, and checks every server keeps exactly the access it had.

const migration = (env.TEST_MIGRATIONS as { name: string; queries: string[] }[])
  .find(m => m.name.startsWith('0023_'))!

async function oldSettings(guildId: string, cols: Record<string, string>) {
  const names = Object.keys(cols)
  await env.DB.prepare(`
    INSERT INTO guild_settings (guild_id${names.map(n => `, ${n}`).join('')})
    VALUES (?1${names.map((_, i) => `, ?${i + 2}`).join('')})
  `).bind(guildId, ...Object.values(cols)).run()
}

describe('migration 0023', () => {
  it('carries bumpers, inviters, and the claim and /party host policies over', async () => {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM permission_audience'),
      env.DB.prepare('DELETE FROM permission_grants'),
      env.DB.prepare('DELETE FROM guild_settings'),
    ])
    await oldSettings('840000000000000001', {})   // all defaults
    await oldSettings('840000000000000002', {
      party_bumpers: '["840000000000000101","840000000000000102"]',
      client_inviters: '["840000000000000103"]',
      claim_policy: 'members',
      host_policy: 'anyone',
    })
    await oldSettings('840000000000000003', { claim_policy: 'hosts', party_bumpers: 'not json' })

    for (const q of migration.queries.filter(q => /^\s*INSERT/i.test(q.replace(/^\s*--.*$/gm, '')))) {
      await env.DB.prepare(q).run()
    }

    // What the old Settings fields read as, from the new tables.
    const users = (s: PermissionState) => s.grants.filter(g => g.type === 'user').map(g => g.id)
    const after = async (g: string) => {
      const p: Record<PermissionKey, PermissionState> = await getGuildPermissions(env.DB, g)
      return {
        partyBumpers: users(p['party.bump']),
        clientInviters: users(p['client.invite']),
        claim: p['party.claim'].audience,
        hostCommand: p['party.host_command'].audience,
      }
    }
    expect(await after('840000000000000001')).toEqual({
      partyBumpers: [], clientInviters: [], claim: 'everyone', hostCommand: 'granted',
    })
    expect(await after('840000000000000002')).toEqual({
      partyBumpers: ['840000000000000101', '840000000000000102'],
      clientInviters: ['840000000000000103'],
      claim: 'members',
      hostCommand: 'everyone',
    })
    expect(await after('840000000000000003')).toEqual({
      partyBumpers: [], clientInviters: [], claim: 'granted', hostCommand: 'granted',
    })

    // Servers on the defaults get no rows at all.
    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM permission_audience WHERE guild_id = '840000000000000001'")
      .first<{ n: number }>()
    expect(rows!.n).toBe(0)
  })
})
