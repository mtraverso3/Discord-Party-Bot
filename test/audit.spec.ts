import { env } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleAdminApi } from '../src/admin/api'
import { handleParty } from '../src/commands/party'
import * as parties from '../src/store/parties'
import * as history from '../src/store/history'
import { appendAudit, getAudit } from '../src/store/audit'
import { saveRulesGate } from '../src/store/rules'
import { createTemplate } from '../src/store/templates'
import { describeAdminAction, diffFields } from '../src/admin/audit'

// The audit log should say what happened, with names captured at the time,
// not just which API path was hit.

let seq = 0
const newGuild = () => String(600000000000000000n + BigInt(++seq))
const user = (id: string, name: string) => ({ userId: id, username: `${id}_un`, displayName: name })
const MEMBER = '610000000000000002'
const ADMIN_EMAIL = 'boss@example.com'

const original = globalThis.fetch
beforeEach(() => {
  globalThis.fetch = vi.fn(async (input: any) => {
    const path = new URL(typeof input === 'string' ? input : input.url).pathname
    if (path.endsWith(`/members/${MEMBER}`)) {
      return Response.json({ user: { id: MEMBER, username: 'sam_un', global_name: 'Sam' }, nick: 'Sammy' })
    }
    if (path.includes('/channels/')) return Response.json({ id: 'msg', channel_id: 'chan' })
    return new Response('not found', { status: 404 })
  }) as any
})
afterEach(() => { globalThis.fetch = original })

async function call(guildId: string, method: string, path: string, body?: unknown) {
  const url = new URL(`http://x/admin/api${path}?guild=${guildId}`)
  const init: RequestInit = { method }
  if (body !== undefined) {
    init.body = JSON.stringify(body)
    init.headers = { 'content-type': 'application/json' }
  }
  return handleAdminApi(new Request(url, init), env, url, ADMIN_EMAIL)
}

async function seedParty(guildId: string, id = 'AUD001') {
  const created = await parties.createParty(env.DB, {
    id, guildId, name: 'Friday ARAM', description: '', game: 'Other',
    owner: user('610000000000000001', 'Olive'), maxSize: 5,
  })
  if (!created.ok) throw new Error(created.message)
  await parties.joinParty(env.DB, guildId, id, user(MEMBER, 'Sammy'))
  return { historyId: (await history.activeSessionId(env.DB, guildId, id))! }
}

describe('audit store', () => {
  it('round-trips the descriptive fields', async () => {
    const g = newGuild()
    await appendAudit(env.DB, g, {
      ts: 1, method: 'POST', path: '/parties/AB12CD/close', source: 'dashboard', email: 'a@b.c',
      action: 'party.close', summary: 'Closed party "X"',
      target: { type: 'party', id: 'AB12CD', label: 'X', historyId: 7 },
      details: { refs: [{ type: 'user', id: '1', label: 'One' }] },
    })
    const [e] = await getAudit(env.DB, g)
    expect(e).toMatchObject({
      method: 'POST', path: '/parties/AB12CD/close', source: 'dashboard', action: 'party.close',
      summary: 'Closed party "X"', target: { type: 'party', id: 'AB12CD', label: 'X', historyId: 7 },
      details: { refs: [{ type: 'user', id: '1', label: 'One' }] },
    })
  })

  it('still reads old path-only rows', async () => {
    const g = newGuild()
    await env.DB.prepare('INSERT INTO audit_log (guild_id, ts, email, method, path) VALUES (?1, 5, NULL, ?2, ?3)')
      .bind(g, 'POST', '/clear').run()
    const [e] = await getAudit(env.DB, g)
    expect(e).toMatchObject({ ts: 5, method: 'POST', path: '/clear' })
    expect(e!.summary).toBeUndefined()
    expect(e!.target).toBeUndefined()
  })

  it('pages back with `before`', async () => {
    const g = newGuild()
    for (let i = 0; i < 5; i++) await appendAudit(env.DB, g, { ts: i, method: 'POST', path: `/n/${i}` })
    const first = await getAudit(env.DB, g, { limit: 2 })
    expect(first.map(e => e.path)).toEqual(['/n/4', '/n/3'])
    const next = await getAudit(env.DB, g, { limit: 2, before: first.at(-1)!.id })
    expect(next.map(e => e.path)).toEqual(['/n/2', '/n/1'])
  })

  it('drops an oversized diff but keeps the references', async () => {
    const g = newGuild()
    await appendAudit(env.DB, g, {
      ts: 1, method: 'PATCH', path: '/x',
      details: { refs: [{ type: 'party', id: 'P' }], changes: [{ field: 'banlist', added: Array(2000).fill('Teemo') }] },
    })
    const [e] = await getAudit(env.DB, g)
    expect(e!.details).toEqual({ refs: [{ type: 'party', id: 'P' }], truncated: true })
  })
})

describe('dashboard actions', () => {
  it('names the party and links its history session', async () => {
    const g = newGuild()
    const { historyId } = await seedParty(g)
    expect((await call(g, 'POST', '/parties/AUD001/close')).status).toBe(200)
    const [e] = await getAudit(env.DB, g)
    expect(e).toMatchObject({
      source: 'dashboard', email: ADMIN_EMAIL, action: 'party.close', summary: 'Closed party "Friday ARAM"',
      target: { type: 'party', id: 'AUD001', label: 'Friday ARAM', historyId },
    })
  })

  it('keeps the name and session after the party is disbanded', async () => {
    const g = newGuild()
    const { historyId } = await seedParty(g)
    expect((await call(g, 'DELETE', '/parties/AUD001')).status).toBe(200)
    const [e] = await getAudit(env.DB, g)
    expect(e).toMatchObject({ action: 'party.disband', summary: 'Disbanded party "Friday ARAM"', target: { historyId } })
  })

  it('names the member removed', async () => {
    const g = newGuild()
    await seedParty(g)
    expect((await call(g, 'DELETE', `/parties/AUD001/members/${MEMBER}`)).status).toBe(200)
    const [e] = await getAudit(env.DB, g)
    expect(e!.summary).toBe('Removed Sammy from party "Friday ARAM"')
    expect(e!.details?.refs).toEqual([{ type: 'user', id: MEMBER, label: 'Sammy' }])
  })

  it('records what an edit changed', async () => {
    const g = newGuild()
    await seedParty(g)
    expect((await call(g, 'PATCH', '/parties/AUD001', { maxSize: 8, description: 'bring snacks' })).status).toBe(200)
    const [e] = await getAudit(env.DB, g)
    expect(e!.summary).toBe('Edited party "Friday ARAM": description, player cap')
    expect(e!.details?.changes).toEqual([
      { field: 'description', from: '', to: 'bring snacks' },
      { field: 'maxSize', from: 5, to: 8 },
    ])
  })

  it('diffs guild settings, lists included', async () => {
    const g = newGuild()
    expect((await call(g, 'PATCH', '/settings', { defaultCap: 7, customGames: ['Deadlock'] })).status).toBe(200)
    const [e] = await getAudit(env.DB, g)
    expect(e!.action).toBe('settings.update')
    expect(e!.summary).toBe('Updated settings: default cap, custom games')
    expect(e!.details?.changes).toEqual([
      { field: 'defaultCap', from: 10, to: 7 },
      { field: 'customGames', added: ['Deadlock'], removed: [] },
    ])
  })

  it('says which grants a permission change added and removed', async () => {
    const g = newGuild()
    expect((await call(g, 'PATCH', '/permissions/party.bump', {
      audience: 'granted', grants: [{ type: 'user', id: MEMBER }],
    })).status).toBe(200)
    expect((await call(g, 'PATCH', '/permissions/party.bump', {
      audience: 'everyone', grants: [{ type: 'discord_perm', id: 'MANAGE_ROLES' }],
    })).status).toBe(200)
    const [latest, first] = await getAudit(env.DB, g)
    expect(first).toMatchObject({ action: 'permission.update', summary: 'Changed Bump parties: added Sammy' })
    expect(latest!.summary).toBe('Changed Bump parties: added Manage Roles; removed Sammy; set it to everyone')
    expect(latest!.target).toMatchObject({ type: 'permission', id: 'party.bump', label: 'Bump parties' })
  })

  it('names the template a party was started from', async () => {
    const g = newGuild()
    const t = await createTemplate(env.DB, g, { label: 'Weekly', name: 'Weekly inhouse', game: 'Other', maxSize: 10 })
    if (!t.ok) throw new Error(t.error)
    await call(g, 'DELETE', `/templates/${t.template.id}`)
    const [e] = await getAudit(env.DB, g)
    expect(e).toMatchObject({ action: 'template.delete', summary: 'Deleted template "Weekly"' })
  })

  it('describes rules decisions with the member and reason', async () => {
    const g = newGuild()
    await saveRulesGate(env.DB, g, { enabled: true })
    const res = await call(g, 'POST', `/rules/members/${MEMBER}/approve`, { reason: 'Known regular' })
    expect(res.status).toBe(200)
    const [e] = await getAudit(env.DB, g)
    expect(e).toMatchObject({
      action: 'rules.approve', summary: 'Approved Sammy without the rules check',
      target: { type: 'user', id: MEMBER, label: 'Sammy' }, details: { reason: 'Known regular' },
    })
  })

  it('falls back to method and path for routes it does not know', async () => {
    const d = await describeAdminAction({ env, guildId: newGuild(), method: 'POST', path: '/brand-new', body: {}, before: {}, result: {} })
    expect(d).toEqual({ action: 'other', summary: 'POST /brand-new' })
  })

  it('does not record refused changes', async () => {
    const g = newGuild()
    expect((await call(g, 'POST', '/parties/NOPE00/close')).status).toBe(404)
    expect(await getAudit(env.DB, g)).toEqual([])
  })
})

describe('Discord actions', () => {
  async function run(guildId: string, name: string, opts: Record<string, any> = {}, permissions = (0x8).toString()) {
    const sent: any[] = []
    const args = Object.entries(opts).map(([k, v]) => ({ name: k, value: v }))
    const options = name.startsWith('rules-')
      ? [{ type: 2, name: 'rules', options: [{ type: 1, name: name.slice(6), options: args }] }]
      : [{ type: 1, name, options: args }]
    const c: any = {
      env,
      interaction: {
        guild_id: guildId,
        channel_id: '700000000000000009',
        member: { user: { id: '610000000000000009', username: 'mod_un', global_name: 'Mod' }, nick: 'Moddy', permissions },
        data: {
          options,
          resolved: { users: { [MEMBER]: { id: MEMBER, username: 'sam_un', global_name: 'Sam' } }, members: { [MEMBER]: { nick: 'Sammy' } } },
        },
      },
      followup: (payload: any) => { sent.push(payload); return payload },
    }
    c.flags = () => c
    c.res = (payload: any) => { sent.push(payload); return payload }
    c.resDefer = async (fn: any) => fn(c)
    await handleParty(c)
    return (sent.at(-1)?.content ?? '') as string
  }

  it('records /party clear with the parties it cleared', async () => {
    const g = newGuild()
    const { historyId } = await seedParty(g)
    expect(await run(g, 'clear')).toContain('Cleared 1 party')
    const [e] = await getAudit(env.DB, g)
    expect(e).toMatchObject({
      source: 'discord', method: 'COMMAND', path: '/party clear', actorId: '610000000000000009', actorName: 'Moddy',
      action: 'party.clear', summary: 'Cleared all parties (1)',
      details: { count: 1, refs: [{ type: 'party', id: 'AUD001', label: 'Friday ARAM', historyId }] },
    })
  })

  it('does not record a refused /party clear', async () => {
    const g = newGuild()
    await seedParty(g)
    expect(await run(g, 'clear', {}, '0')).toContain('Only server admins')
    expect(await getAudit(env.DB, g)).toEqual([])
  })

  it('records rules moderation with the member and reason', async () => {
    const g = newGuild()
    await saveRulesGate(env.DB, g, { enabled: true })
    await run(g, 'rules-approve', { member: MEMBER, reason: 'Vouched' })
    await run(g, 'rules-revoke', { member: MEMBER, reason: 'Toxic' })
    const [revoke, approve] = await getAudit(env.DB, g)
    expect(approve).toMatchObject({ path: '/party rules approve', action: 'rules.approve', summary: 'Approved Sammy without the rules check', details: { reason: 'Vouched' } })
    expect(revoke).toMatchObject({ path: '/party rules revoke', action: 'rules.revoke', summary: "Revoked Sammy's rules approval", details: { reason: 'Toxic' } })
  })
})

describe('diffFields', () => {
  it('skips unchanged fields and treats missing as null', () => {
    expect(diffFields({ a: 1, b: undefined }, { a: 1, b: null }, ['a', 'b'])).toEqual([])
    expect(diffFields({ a: 1 }, { a: 2 }, ['a'])).toEqual([{ field: 'a', from: 1, to: 2 }])
  })
})
