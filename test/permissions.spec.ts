import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import {
  actorFromInteraction, actorFromUser, can, defaultState, permissionsFor, sanitizeState, type Actor,
} from '../src/lib/permissions'
import {
  applyLegacyAccessSettings, getGuildPermissions, legacyAccessSettings, setGuildPermission,
} from '../src/store/permissions'
import { addAdmin } from '../src/store/adminAuth'

let seq = 0
const guild = () => String(830000000000000000n + BigInt(++seq))

const USER = '830000000000000101'
const OTHER = '830000000000000102'
const ROLE = '830000000000000201'
const OTHER_ROLE = '830000000000000202'

const MANAGE_GUILD = 0x20n
const MANAGE_ROLES = 0x10000000n
const ADMINISTRATOR = 0x8n

const actor = (extra: Partial<Actor> = {}): Actor => ({ userId: USER, roleIds: [], perms: 0n, ...extra })

describe('actors', () => {
  it('reads roles and permission bits from an interaction', () => {
    const a = actorFromInteraction({ member: { user: { id: USER }, roles: [ROLE], permissions: '32' } })
    expect(a).toEqual({ userId: USER, roleIds: [ROLE], perms: MANAGE_GUILD })
  })

  it('copes with a DM-style interaction and bad permission strings', () => {
    expect(actorFromInteraction({ user: { id: USER } })).toEqual({ userId: USER, roleIds: [], perms: null })
    expect(actorFromInteraction({ member: { user: { id: USER }, permissions: 'nope' } }).perms).toBeNull()
  })
})

describe('defaults match the behaviour before permissions existed', () => {
  it('hosting: Manage Server only', async () => {
    const g = guild()
    expect(await can(env, g, actor({ perms: MANAGE_GUILD }), 'party.host')).toBe(true)
    expect(await can(env, g, actor(), 'party.host')).toBe(false)
  })

  it('/party host: hosts only', async () => {
    const g = guild()
    expect(await can(env, g, actor({ perms: MANAGE_GUILD }), 'party.host_command')).toBe(true)
    expect(await can(env, g, actor(), 'party.host_command')).toBe(false)
  })

  it('claiming: anyone', async () => {
    expect(await can(env, guild(), actor(), 'party.claim')).toBe(true)
  })

  it('bumping and desktop client invites: nobody beyond the owner', async () => {
    const g = guild()
    expect(await can(env, g, actor(), 'party.bump')).toBe(false)
    expect(await can(env, g, actor({ perms: MANAGE_GUILD }), 'party.bump')).toBe(false)
    expect(await can(env, g, actorFromUser(USER), 'client.invite')).toBe(false)
  })

  it('rules moderation: Manage Roles', async () => {
    const g = guild()
    expect(await can(env, g, actor({ perms: MANAGE_ROLES }), 'rules.moderate')).toBe(true)
    expect(await can(env, g, actor({ perms: MANAGE_GUILD }), 'rules.moderate')).toBe(false)
  })

  it('clearing every party: Administrator', async () => {
    const g = guild()
    expect(await can(env, g, actor({ perms: ADMINISTRATOR }), 'party.clear')).toBe(true)
    expect(await can(env, g, actor({ perms: MANAGE_GUILD | MANAGE_ROLES }), 'party.clear')).toBe(false)
  })
})

describe('full access', () => {
  it('Discord Administrator passes every check', async () => {
    const g = guild()
    const checker = await permissionsFor(env, g, actor({ perms: ADMINISTRATOR }))
    for (const key of ['party.host', 'party.bump', 'client.invite', 'rules.moderate', 'party.clear'] as const) {
      expect(await checker.can(key)).toBe(true)
    }
  })

  it("a server's dashboard admins pass every check, on that server only", async () => {
    const g = guild()
    await addAdmin(env.DB, { guildId: g, userId: USER, displayName: '', addedBy: null })
    expect(await can(env, g, actor(), 'party.bump')).toBe(true)
    expect(await can(env, g, actorFromUser(USER), 'client.invite')).toBe(true)
    expect(await can(env, guild(), actor(), 'party.bump')).toBe(false)
  })
})

describe('grants', () => {
  it('to a role, a member, or a Discord permission', async () => {
    const g = guild()
    await setGuildPermission(env.DB, g, 'party.bump', {
      audience: 'granted',
      grants: [{ type: 'role', id: ROLE }, { type: 'user', id: OTHER }, { type: 'discord_perm', id: 'MANAGE_ROLES' }],
    }, 'test')

    expect(await can(env, g, actor({ roleIds: [ROLE] }), 'party.bump')).toBe(true)
    expect(await can(env, g, actor({ roleIds: [OTHER_ROLE] }), 'party.bump')).toBe(false)
    expect(await can(env, g, actor({ userId: OTHER }), 'party.bump')).toBe(true)
    expect(await can(env, g, actor({ perms: MANAGE_ROLES }), 'party.bump')).toBe(true)
    expect(await can(env, g, actor(), 'party.bump')).toBe(false)
  })

  it('a member known only by ID matches member grants, not role grants', async () => {
    const g = guild()
    await setGuildPermission(env.DB, g, 'client.invite', {
      audience: 'granted', grants: [{ type: 'role', id: ROLE }, { type: 'user', id: OTHER }],
    }, 'test')
    expect(await can(env, g, actorFromUser(OTHER), 'client.invite')).toBe(true)
    expect(await can(env, g, actorFromUser(USER), 'client.invite')).toBe(false)
  })

  it('removing the default Discord-permission grant takes it away', async () => {
    const g = guild()
    await setGuildPermission(env.DB, g, 'party.host', { audience: 'granted', grants: [{ type: 'role', id: ROLE }] }, 'test')
    expect(await can(env, g, actor({ perms: MANAGE_GUILD }), 'party.host')).toBe(false)
    expect(await can(env, g, actor({ roleIds: [ROLE] }), 'party.host')).toBe(true)
  })

  it('the Everyone audience lets anyone through', async () => {
    const g = guild()
    await setGuildPermission(env.DB, g, 'party.host_command', { audience: 'everyone', grants: [] }, 'test')
    expect(await can(env, g, actor(), 'party.host_command')).toBe(true)
    // ...without widening what it does not imply.
    expect(await can(env, g, actor(), 'party.host')).toBe(false)
  })

  it('claiming: party members, or hosts, under the members audience', async () => {
    const g = guild()
    await setGuildPermission(env.DB, g, 'party.claim', { audience: 'members', grants: [] }, 'test')
    expect(await can(env, g, actor(), 'party.claim', { isPartyMember: true })).toBe(true)
    expect(await can(env, g, actor(), 'party.claim', { isPartyMember: false })).toBe(false)
    expect(await can(env, g, actor({ perms: MANAGE_GUILD }), 'party.claim')).toBe(true)
  })

  it('claiming: hosts only under the granted audience', async () => {
    const g = guild()
    await setGuildPermission(env.DB, g, 'party.claim', { audience: 'granted', grants: [] }, 'test')
    expect(await can(env, g, actor(), 'party.claim', { isPartyMember: true })).toBe(false)
    expect(await can(env, g, actor({ perms: MANAGE_GUILD }), 'party.claim')).toBe(true)
  })

  it('hosts can use /party host whatever its audience', async () => {
    const g = guild()
    await setGuildPermission(env.DB, g, 'party.host', { audience: 'granted', grants: [{ type: 'role', id: ROLE }] }, 'test')
    expect(await can(env, g, actor({ roleIds: [ROLE] }), 'party.host_command')).toBe(true)
  })

  it('replacing grants keeps when unchanged ones were added', async () => {
    const g = guild()
    await setGuildPermission(env.DB, g, 'party.bump', { audience: 'granted', grants: [{ type: 'user', id: USER }] }, 'first')
    await setGuildPermission(env.DB, g, 'party.bump', {
      audience: 'granted', grants: [{ type: 'user', id: USER }, { type: 'role', id: ROLE }],
    }, 'second')
    const rows = await env.DB.prepare('SELECT subject_id, added_by FROM permission_grants WHERE guild_id = ?1 ORDER BY subject_id')
      .bind(g).all<{ subject_id: string; added_by: string }>()
    expect(rows.results).toEqual([
      { subject_id: USER, added_by: 'first' },
      { subject_id: ROLE, added_by: 'second' },
    ])
    await setGuildPermission(env.DB, g, 'party.bump', { audience: 'granted', grants: [] }, 'third')
    expect((await getGuildPermissions(env.DB, g))['party.bump'].grants).toEqual([])
  })
})

describe('sanitizing', () => {
  it('drops bad grants and duplicates, and falls back to an allowed audience', () => {
    const s = sanitizeState('party.host', {
      audience: 'everyone',   // not allowed for hosting
      grants: [
        { type: 'user', id: USER }, { type: 'user', id: USER }, { type: 'user', id: 'nope' },
        { type: 'role', id: ROLE }, { type: 'discord_perm', id: 'ADMINISTRATOR' }, { type: 'discord_perm', id: 'MANAGE_GUILD' },
        { type: 'other', id: USER }, null,
      ],
    })
    expect(s).toEqual({
      audience: 'granted',
      grants: [{ type: 'user', id: USER }, { type: 'role', id: ROLE }, { type: 'discord_perm', id: 'MANAGE_GUILD' }],
    })
  })

  it('a server that never changed anything gets the defaults', async () => {
    const perms = await getGuildPermissions(env.DB, guild())
    expect(perms['party.host']).toEqual(defaultState('party.host'))
    expect(perms['party.claim']).toEqual({ audience: 'everyone', grants: [] })
  })
})

describe('the Settings page fields', () => {
  it('map onto permissions and back', async () => {
    const g = guild()
    await applyLegacyAccessSettings(env.DB, g, {
      partyBumpers: [USER], clientInviters: [OTHER], claimPolicy: 'members', hostPolicy: 'anyone',
    }, 'test')
    expect(legacyAccessSettings(await getGuildPermissions(env.DB, g))).toEqual({
      partyBumpers: [USER], clientInviters: [OTHER], claimPolicy: 'members', hostPolicy: 'anyone',
    })
    await applyLegacyAccessSettings(env.DB, g, { claimPolicy: 'hosts', hostPolicy: 'hosts' }, 'test')
    expect(legacyAccessSettings(await getGuildPermissions(env.DB, g))).toMatchObject({ claimPolicy: 'hosts', hostPolicy: 'hosts' })
  })

  it('editing the member list leaves role grants alone', async () => {
    const g = guild()
    await setGuildPermission(env.DB, g, 'party.bump', {
      audience: 'granted', grants: [{ type: 'role', id: ROLE }, { type: 'user', id: USER }],
    }, 'test')
    await applyLegacyAccessSettings(env.DB, g, { partyBumpers: [OTHER] }, 'test')
    expect((await getGuildPermissions(env.DB, g))['party.bump'].grants).toEqual([
      { type: 'role', id: ROLE }, { type: 'user', id: OTHER },
    ])
  })
})
