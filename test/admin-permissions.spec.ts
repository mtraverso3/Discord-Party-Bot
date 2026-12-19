import { env } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleAdminApi } from '../src/admin/api'
import { addAdmin } from '../src/store/adminAuth'
import { getGuildPermissions, setGuildPermission } from '../src/store/permissions'
import { canUser } from '../src/lib/permissions'

// The Permissions page API, and role grants for members known only by ID
// (the desktop client). Discord's guild (owner + roles) and member endpoints
// are stubbed through the global fetch.

let seq = 0
const newGuild = () => String(850000000000000000n + BigInt(++seq))

const OWNER = '851000000000000001'
const MOD = '851000000000000002'
const PLAIN = '851000000000000003'
const STRANGER = '851000000000000004'
const MODS_ROLE = '852000000000000001'
const MANAGERS_ROLE = '852000000000000002'

let discordCalls: string[] = []
const original = globalThis.fetch
beforeEach(() => {
  discordCalls = []
  globalThis.fetch = vi.fn(async (input: any) => {
    const path = new URL(typeof input === 'string' ? input : input.url).pathname
    discordCalls.push(path)
    const g = path.match(/^\/api\/v10\/guilds\/(\d+)/)?.[1]
    if (g && path === `/api/v10/guilds/${g}`) {
      return Response.json({
        owner_id: OWNER,
        roles: [
          { id: g, name: '@everyone', color: 0, position: 0, managed: false, permissions: '0' },
          { id: MODS_ROLE, name: 'Mods', color: 0x3498db, position: 2, managed: false, permissions: '0' },
          { id: MANAGERS_ROLE, name: 'Managers', color: 0, position: 1, managed: false, permissions: String(0x20) },
        ],
      })
    }
    const member = path.match(/\/members\/(\d+)$/)?.[1]
    if (member === MOD) return Response.json({ user: { id: MOD, username: 'mod_un' }, nick: 'Moddy', roles: [MODS_ROLE] })
    if (member === PLAIN) return Response.json({ user: { id: PLAIN, username: 'plain_un' }, roles: [MANAGERS_ROLE] })
    if (member === OWNER) return Response.json({ user: { id: OWNER, username: 'owner_un' }, roles: [] })
    if (member) return new Response('Unknown Member', { status: 404 })
    return new Response('not found', { status: 404 })
  }) as any
})
afterEach(() => { globalThis.fetch = original })

async function call(guildId: string, method: string, path: string, body?: unknown, email = 'boss@example.com') {
  const url = new URL(`http://x/admin/api${path}${path.includes('?') ? '&' : '?'}guild=${guildId}`)
  const init: RequestInit = { method }
  if (body !== undefined) {
    init.body = JSON.stringify(body)
    init.headers = { 'content-type': 'application/json' }
  }
  return handleAdminApi(new Request(url, init), env, url, email)
}

describe('GET /permissions', () => {
  it('lists every permission with its defaults and named grants', async () => {
    const g = newGuild()
    await setGuildPermission(env.DB, g, 'party.bump', {
      audience: 'granted', grants: [{ type: 'role', id: MODS_ROLE }, { type: 'user', id: MOD }],
    }, null)
    const res = await call(g, 'GET', '/permissions')
    expect(res.status).toBe(200)
    const body = await res.json<any>()
    expect(body.rolesAvailable).toBe(true)
    expect(body.permissions.map((p: any) => p.key)).toContain('rules.moderate')

    const bump = body.permissions.find((p: any) => p.key === 'party.bump')
    expect(bump).toMatchObject({ label: 'Bump parties', implicit: "The party's host", audience: 'granted' })
    expect(bump.grants).toEqual([
      { type: 'role', id: MODS_ROLE, name: 'Mods', color: 0x3498db },
      { type: 'user', id: MOD, name: 'Moddy' },
    ])
    const host = body.permissions.find((p: any) => p.key === 'party.host')
    expect(host.grants).toEqual([{ type: 'discord_perm', id: 'MANAGE_GUILD', name: 'Manage Server' }])
    const claim = body.permissions.find((p: any) => p.key === 'party.claim')
    expect(claim.impliedBy).toEqual(['Manage unclaimed parties'])
  })

  it('marks a role that was deleted from the server', async () => {
    const g = newGuild()
    await setGuildPermission(env.DB, g, 'party.bump', { audience: 'granted', grants: [{ type: 'role', id: '852000000000000999' }] }, null)
    const body = await (await call(g, 'GET', '/permissions')).json<any>()
    expect(body.permissions.find((p: any) => p.key === 'party.bump').grants[0].missing).toBe(true)
  })
})

describe('GET /roles', () => {
  it('lists roles highest first, without @everyone', async () => {
    const roles = await (await call(newGuild(), 'GET', '/roles')).json<any[]>()
    expect(roles.map(r => r.name)).toEqual(['Mods', 'Managers'])
  })
})

describe('PATCH /permissions/:key', () => {
  it('saves the audience and grants and returns them named', async () => {
    const g = newGuild()
    const res = await call(g, 'PATCH', '/permissions/client.invite', {
      audience: 'granted', grants: [{ type: 'role', id: MODS_ROLE }],
    })
    expect(res.status).toBe(200)
    expect((await res.json<any>()).grants).toEqual([{ type: 'role', id: MODS_ROLE, name: 'Mods', color: 0x3498db }])
    expect((await getGuildPermissions(env.DB, g))['client.invite'].grants).toEqual([{ type: 'role', id: MODS_ROLE }])
  })

  it('refuses unknown permissions, audiences, malformed grants and foreign roles', async () => {
    const g = newGuild()
    expect((await call(g, 'PATCH', '/permissions/party.nope', { audience: 'granted', grants: [] })).status).toBe(404)
    expect((await call(g, 'PATCH', '/permissions/party.host', { audience: 'everyone', grants: [] })).status).toBe(400)
    expect((await call(g, 'PATCH', '/permissions/party.bump', { audience: 'granted' })).status).toBe(400)
    expect((await call(g, 'PATCH', '/permissions/party.bump', {
      audience: 'granted', grants: [{ type: 'user', id: 'not-an-id' }],
    })).status).toBe(400)
    expect((await call(g, 'PATCH', '/permissions/party.bump', {
      audience: 'granted', grants: [{ type: 'discord_perm', id: 'ADMINISTRATOR' }],
    })).status).toBe(400)
    expect((await call(g, 'PATCH', '/permissions/party.bump', {
      audience: 'granted', grants: [{ type: 'role', id: '852000000000000999' }],
    })).status).toBe(400)
    expect((await getGuildPermissions(env.DB, g))['party.bump'].grants).toEqual([])
  })

  it('lets a deleted role that is already listed stay while other grants change', async () => {
    const g = newGuild()
    const gone = { type: 'role' as const, id: '852000000000000999' }
    await setGuildPermission(env.DB, g, 'party.bump', { audience: 'granted', grants: [gone] }, null)
    const res = await call(g, 'PATCH', '/permissions/party.bump', { audience: 'granted', grants: [gone, { type: 'user', id: MOD }] })
    expect(res.status).toBe(200)
  })

  it('is open to the server\'s dashboard admins, not only super admins', async () => {
    const g = newGuild()
    await addAdmin(env.DB, { guildId: g, userId: MOD, displayName: 'Moddy', addedBy: null })
    const res = await call(g, 'PATCH', '/permissions/party.bump', { audience: 'everyone', grants: [] }, `${MOD}@${g}.discord.local`)
    expect(res.status).toBe(200)
  })
})

describe('GET /permissions/check', () => {
  it('explains each permission for a member with a granted role', async () => {
    const g = newGuild()
    await setGuildPermission(env.DB, g, 'party.bump', { audience: 'granted', grants: [{ type: 'role', id: MODS_ROLE }] }, null)
    const body = await (await call(g, 'GET', `/permissions/check?user=${MOD}`)).json<any>()
    expect(body).toMatchObject({ userId: MOD, name: 'Moddy', rolesKnown: true, roles: [{ id: MODS_ROLE, name: 'Mods' }] })
    const by = (k: string) => body.results.find((r: any) => r.key === k)
    expect(by('party.bump')).toMatchObject({ allowed: true, reason: 'Role Mods' })
    expect(by('party.claim')).toMatchObject({ allowed: true, reason: 'Everyone has it' })
    expect(by('party.host')).toMatchObject({ allowed: false, reason: null })
  })

  it("counts a role's Discord permissions, and the server owner as Administrator", async () => {
    const g = newGuild()
    const plain = await (await call(g, 'GET', `/permissions/check?user=${PLAIN}`)).json<any>()
    expect(plain.results.find((r: any) => r.key === 'party.host')).toMatchObject({ allowed: true, reason: 'Manage Server permission' })
    expect(plain.results.find((r: any) => r.key === 'party.claim')).toMatchObject({ allowed: true })
    expect(plain.results.find((r: any) => r.key === 'party.host_command')).toMatchObject({ allowed: true, reason: 'Through Manage unclaimed parties' })

    const owner = await (await call(g, 'GET', `/permissions/check?user=${OWNER}`)).json<any>()
    expect(owner.results.every((r: any) => r.allowed && r.reason === 'Discord Administrator')).toBe(true)
  })

  it('still answers for someone Discord does not know, from grants by name', async () => {
    const g = newGuild()
    await setGuildPermission(env.DB, g, 'party.bump', { audience: 'granted', grants: [{ type: 'user', id: STRANGER }] }, null)
    const body = await (await call(g, 'GET', `/permissions/check?user=${STRANGER}`)).json<any>()
    expect(body.rolesKnown).toBe(false)
    expect(body.results.find((r: any) => r.key === 'party.bump')).toMatchObject({ allowed: true, reason: 'Granted by name' })
  })

  it('wants a user ID', async () => {
    expect((await call(newGuild(), 'GET', '/permissions/check?user=nope')).status).toBe(400)
  })
})

describe('members known only by ID (desktop client)', () => {
  it('match a role grant after a member lookup', async () => {
    const g = newGuild()
    await setGuildPermission(env.DB, g, 'client.invite', { audience: 'granted', grants: [{ type: 'role', id: MODS_ROLE }] }, null)
    expect(await canUser(env, g, MOD, 'client.invite')).toBe(true)
    expect(await canUser(env, g, PLAIN, 'client.invite')).toBe(false)
  })

  it("don't cost a Discord call when only member grants exist", async () => {
    const g = newGuild()
    await setGuildPermission(env.DB, g, 'client.invite', { audience: 'granted', grants: [{ type: 'user', id: MOD }] }, null)
    expect(await canUser(env, g, MOD, 'client.invite')).toBe(true)
    expect(await canUser(env, g, PLAIN, 'client.invite')).toBe(false)
    expect(discordCalls).toEqual([])
  })

  it('fall back to member grants when Discord is unreachable', async () => {
    const g = newGuild()
    await setGuildPermission(env.DB, g, 'client.invite', {
      audience: 'granted', grants: [{ type: 'role', id: MODS_ROLE }, { type: 'user', id: STRANGER }],
    }, null)
    globalThis.fetch = vi.fn(async () => { throw new Error('network down') }) as any
    expect(await canUser(env, g, STRANGER, 'client.invite')).toBe(true)
    expect(await canUser(env, g, MOD, 'client.invite')).toBe(false)
  })
})
