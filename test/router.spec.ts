import { env } from 'cloudflare:test'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../src/index'
import * as parties from '../src/store/parties'
import { publishRulesConfig, saveRulesGate } from '../src/store/rules'

// Interactions that go through discord-hono's router, end to end: a signed
// request into the Worker, discord-hono's real Context, and the follow-up it
// sends to Discord. The handler tests elsewhere use hand-made contexts, so
// they can't tell when discord-hono changes how it parses custom_ids, which
// token it sends, or how it replies. These tests can.

let keys: CryptoKeyPair
let publicKeyHex: string
beforeAll(async () => {
  keys = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey) as ArrayBuffer)
  publicKeyHex = [...raw].map(b => b.toString(16).padStart(2, '0')).join('')
})

type Call = { url: string; method: string; auth: string | null; body: any }
let calls: Call[]
let respond: (call: Call) => Response
const original = globalThis.fetch
beforeEach(() => {
  calls = []
  respond = () => Response.json({ id: 'posted', channel_id: 'chan' })
  globalThis.fetch = vi.fn(async (input: any, init?: any) => {
    const headers = new Headers(init?.headers)
    const call = {
      url: String(input),
      method: init?.method ?? 'GET',
      auth: headers.get('authorization'),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    }
    calls.push(call)
    return respond(call)
  }) as any
})
afterEach(() => { globalThis.fetch = original })

const testEnv = () => ({ ...env, DISCORD_PUBLIC_KEY: publicKeyHex })

async function signed(body: unknown) {
  const text = JSON.stringify(body)
  const timestamp = String(Math.floor(Date.now() / 1000))
  const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', keys.privateKey, new TextEncoder().encode(timestamp + text)))
  const hex = [...sig].map(b => b.toString(16).padStart(2, '0')).join('')
  return new Request('https://party.example.test/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-signature-ed25519': hex, 'x-signature-timestamp': timestamp },
    body: text,
  })
}

/** Send one interaction through the Worker and wait for its background work. */
async function send(interaction: Record<string, unknown>) {
  const pending: Promise<unknown>[] = []
  const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p) }, passThroughOnException() {} } as any
  const res = await worker.fetch(await signed({ id: 'i1', application_id: 'test-app', token: 'tok', ...interaction }), testEnv(), ctx)
  await Promise.all(pending)
  return { status: res.status, body: await res.json<any>() }
}

/** The follow-ups that edited the deferred reply, in order. */
const followups = () => calls.filter(c => c.url.includes('/webhooks/test-app/tok/messages/@original'))

let seq = 0
const guild = () => String(960000000000000000n + BigInt(++seq))
const OWNER = '961000000000000001'
const OTHER = '961000000000000002'
const member = (id: string) => ({ user: { id, username: `user${id.slice(-1)}` }, permissions: '0' })

const button = (g: string, who: string, custom_id: string) =>
  send({ type: 3, guild_id: g, channel_id: '760000000000000001', member: member(who), message: { id: 'm1' }, data: { component_type: 2, custom_id } })

async function makeParty(g: string) {
  const created = await parties.createParty(env.DB, {
    id: 'RTR001', guildId: g, name: 'Router', description: '', game: 'Other',
    owner: { userId: OWNER, username: OWNER, displayName: 'Owner' }, maxSize: 5,
  })
  if (!created.ok) throw new Error(created.message)
}

describe('deferred replies', () => {
  it('a slash command defers ephemerally, then edits the reply with the bot token', async () => {
    const { body } = await send({
      type: 2, guild_id: guild(), channel_id: '760000000000000001', member: member(OWNER),
      data: { name: 'party', options: [{ type: 1, name: 'list', options: [] }] },
    })
    expect(body).toEqual({ type: 5, data: { flags: 64 } })
    const [reply, ...rest] = followups()
    expect(rest).toHaveLength(0)
    expect(reply!.method).toBe('PATCH')
    expect(reply!.url).toBe('https://discord.com/api/v10/webhooks/test-app/tok/messages/@original')
    expect(reply!.auth).toBe('Bot test-token')
    expect(reply!.body.flags).toBe(64)
  })

  it('retries a rate-limited follow-up once', async () => {
    let first = true
    respond = call => {
      if (call.url.includes('/messages/@original') && first) {
        first = false
        return new Response('{}', { status: 429, headers: { 'retry-after': '0' } })
      }
      return Response.json({ id: 'posted' })
    }
    await send({
      type: 2, guild_id: guild(), channel_id: '760000000000000001', member: member(OWNER),
      data: { name: 'party', options: [{ type: 1, name: 'list', options: [] }] },
    })
    expect(followups()).toHaveLength(2)
  })
})

describe('party buttons read the party ID after the ";"', () => {
  it('Join adds the clicker to that party', async () => {
    const g = guild()
    await makeParty(g)
    const { body } = await button(g, OTHER, 'party_join;RTR001')
    expect(body).toEqual({ type: 5, data: { flags: 64 } })
    expect((await parties.getParty(env.DB, g, 'RTR001'))!.members.map(m => m.userId)).toEqual([OWNER, OTHER])
    expect(followups().at(-1)!.body.content).not.toContain('no longer exists')
  })

  it('Queue, BRB and Leave act on that party too', async () => {
    const g = guild()
    await makeParty(g)
    await button(g, OTHER, 'party_queue;RTR001')
    expect((await parties.getParty(env.DB, g, 'RTR001'))!.members.map(m => m.userId)).toContain(OTHER)

    await button(g, OTHER, 'party_away;RTR001')
    expect((await parties.getParty(env.DB, g, 'RTR001'))!.members.find(m => m.userId === OTHER)!.away).toBe(true)

    await button(g, OTHER, 'party_leave;RTR001')
    expect((await parties.getParty(env.DB, g, 'RTR001'))!.members.map(m => m.userId)).toEqual([OWNER])
    expect(followups().at(-1)!.body.content).toContain('You left')
  })

  it('a button for a party that is gone says so', async () => {
    const { body } = await button(guild(), OTHER, 'party_leave;GONE01')
    expect(body.type).toBe(5)
    expect(followups().at(-1)!.body.content).toContain('no longer exists')
  })
})

describe('message-editing buttons', () => {
  it('help paging edits the message in place on the requested page', async () => {
    const { body } = await button(guild(), OTHER, 'help_page;2')
    expect(body.type).toBe(7)
    expect(body.data.embeds[0].footer.text).toContain('Page 2 / 3')
  })

  it('rules paging edits the message in place on the requested page', async () => {
    const g = guild()
    await saveRulesGate(env.DB, g, { enabled: true })
    await publishRulesConfig(env.DB, g, {
      pages: [{ title: 'One', text: '1' }, { title: 'Two', text: '2' }],
      questions: [],
      agreement: 'I agree.',
    }, 1, false, 'admin')
    const { body } = await button(g, OTHER, 'rules_page;1')
    expect(body.type).toBe(7)
    expect(body.data.embeds[0].title).toBe('Two')
  })

  it('a rules step button gets the full "<step>;<action>" after the prefix', async () => {
    const g = guild()
    await saveRulesGate(env.DB, g, { enabled: true })
    await publishRulesConfig(env.DB, g, {
      pages: [{ title: 'Conduct', text: 'Be decent.' }],
      questions: [],
      agreement: 'I agree.',
    }, 1, false, 'admin')
    await button(g, OTHER, 'rules_start;go')
    const start = followups().at(-1)!.body
    const next = start.components[0].components[0].custom_id as string
    expect(next.startsWith('rules_step;')).toBe(true)

    const { body } = await button(g, OTHER, next)
    expect(body.type).toBe(7)
    // Moved past the first page instead of being treated as a stale click.
    expect(JSON.stringify(body.data)).not.toContain('no longer valid')
    expect(body.data.embeds?.[0]?.title).not.toBe('Conduct')
  })
})

describe('banlist modal', () => {
  it('opens with the party ID in the custom_id and saves what is submitted', async () => {
    const g = guild()
    await makeParty(g)
    const open = await send({
      type: 2, guild_id: g, channel_id: '760000000000000001', member: member(OWNER),
      data: { name: 'party', options: [{ type: 1, name: 'banlist', options: [] }] },
    })
    expect(open.body.type).toBe(9)
    expect(open.body.data.custom_id).toBe('party_banlist;RTR001')
    const label = open.body.data.components[0]
    expect(label).toMatchObject({ type: 18, label: 'Banlist (one champion per line)' })
    expect(label.component).toMatchObject({ type: 4, custom_id: 'banlist', style: 2, required: false, max_length: 2000 })

    const submit = await send({
      type: 5, guild_id: g, channel_id: '760000000000000001', member: member(OWNER),
      data: {
        custom_id: 'party_banlist;RTR001',
        components: [{ type: 18, component: { type: 4, custom_id: 'banlist', value: 'Ahri\nZed' } }],
      },
    })
    expect(submit.body).toEqual({ type: 5, data: { flags: 64 } })
    expect(followups().at(-1)!.body.content).toContain('2 entries')
    expect((await parties.getParty(env.DB, g, 'RTR001'))!.banlist!.assignments[OWNER]).toBe('Ahri')
  })

  it('prefills the current banlist', async () => {
    const g = guild()
    await makeParty(g)
    await parties.setBanlist(env.DB, g, 'RTR001', OWNER, 'Ahri\nZed')
    const open = await send({
      type: 2, guild_id: g, channel_id: '760000000000000001', member: member(OWNER),
      data: { name: 'party', options: [{ type: 1, name: 'banlist', options: [] }] },
    })
    expect(open.body.data.components[0].component.value).toBe('Ahri\nZed')
  })
})
