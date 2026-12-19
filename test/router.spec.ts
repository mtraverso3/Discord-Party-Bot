import { env } from 'cloudflare:test'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../src/index'
import * as parties from '../src/store/parties'
import { publishRulesConfig, saveRulesGate } from '../src/store/rules'
import { SETTINGS_DEFAULTS, saveGuildSettings } from '../src/store/settings'
import { createTemplate } from '../src/store/templates'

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

const command = (g: string, who: string, name: string, options: Array<{ name: string; value: unknown }> = []) =>
  send({ type: 2, guild_id: g, channel_id: '760000000000000001', member: member(who), data: { name: 'party', options: [{ type: 1, name, options }] } })

const text = (custom_id: string, value: string) => ({ type: 18, component: { type: 4, custom_id, value } })
const pick = (type: number, custom_id: string, value?: string) =>
  ({ type: 18, component: { type, custom_id, values: value ? [value] : [] } })

const modalSubmit = (g: string, who: string, custom_id: string, fields: {
  name?: string; description?: string; capacity?: string; game?: string; voice?: string
}) => send({
  type: 5, guild_id: g, channel_id: '760000000000000001', member: member(who),
  data: {
    custom_id,
    components: [
      text('name', fields.name ?? ''), text('description', fields.description ?? ''),
      text('capacity', fields.capacity ?? '5'), pick(3, 'game', fields.game ?? 'Other'),
      pick(8, 'voice-channel', fields.voice ?? '770000000000000001'),
    ],
  },
})

const lastReply = () => followups().at(-1)?.body.content as string

describe('/party ign autocomplete', () => {
  const complete = async (g: string, typed: string, sub = 'ign') => {
    const { body } = await send({
      type: 4, guild_id: g, member: member(OTHER),
      data: { name: 'party', options: [{ type: 1, name: sub, options: [{ type: 3, name: 'game', value: typed, focused: true }] }] },
    })
    expect(body.type).toBe(8)
    return body.data.choices.map((c: any) => c.value)
  }

  it("suggests the server's enabled games matching what's typed", async () => {
    const g = guild()
    await saveGuildSettings(env.DB, g, { ...SETTINGS_DEFAULTS, customGames: ['Deadlock'], disabledGames: ['LoL PBE'] })
    expect(await complete(g, 'lol')).toEqual(['LoL NA', 'LoL EUW'])
    expect(await complete(g, 'DEAD')).toEqual(['Deadlock'])
    expect(await complete(g, '')).toContain('Other')
  })

  it('offers nothing for other subcommands', async () => {
    expect(await complete(guild(), 'lol', 'join')).toEqual([])
  })
})

describe('create modal', () => {
  it('opens with five labelled fields and the default game picked', async () => {
    const { body } = await command(guild(), OWNER, 'create')
    expect(body.type).toBe(9)
    expect(body.data.custom_id).toBe('party_create')
    const [name, description, capacity, game, voice] = body.data.components
    for (const c of body.data.components) expect(c.type).toBe(18)
    expect(name.component).toMatchObject({ type: 4, custom_id: 'name', style: 1, value: 'user1\'s party', required: false, max_length: 100 })
    expect(description.component).toMatchObject({ type: 4, custom_id: 'description', style: 2, required: false, max_length: 1000 })
    expect(capacity.component).toMatchObject({ type: 4, custom_id: 'capacity', required: true, min_length: 1, max_length: 2 })
    expect(game.component).toMatchObject({ type: 3, custom_id: 'game', min_values: 1, max_values: 1 })
    expect(game.component.options.find((o: any) => o.default)).toMatchObject({ value: 'Other', label: 'Other' })
    expect(voice.component).toEqual({ type: 8, custom_id: 'voice-channel', channel_types: [2], min_values: 1, max_values: 1 })
  })

  it('carries rules:True in the custom_id', async () => {
    const g = guild()
    await saveRulesGate(env.DB, g, { enabled: true })
    const { body } = await command(g, OWNER, 'create', [{ name: 'rules', value: true }])
    expect(body.data.custom_id).toBe('party_create;rules')
  })

  it('defers, then creates the party named after the owner when left blank', async () => {
    const g = guild()
    const { body } = await modalSubmit(g, OWNER, 'party_create', { capacity: '4' })
    expect(body).toEqual({ type: 5, data: { flags: 64 } })
    const [party] = await parties.listParties(env.DB, g)
    expect(party).toMatchObject({ name: 'user1\'s party', maxSize: 4, game: 'Other', voiceChannelId: '770000000000000001' })
    expect(lastReply()).toContain('created')
    expect(followups()[0]!.auth).toBe('Bot test-token')
  })

  it('rejects a bad cap, a missing voice channel, and a disabled game', async () => {
    const g = guild()
    await modalSubmit(g, OWNER, 'party_create', { capacity: '1' })
    expect(lastReply()).toContain('between 2 and 50')
    await modalSubmit(g, OWNER, 'party_create', { voice: '' })
    expect(lastReply()).toContain('voice channel')
    await modalSubmit(g, OWNER, 'party_create', { game: 'Not A Game' })
    expect(lastReply()).toContain('not enabled')
    expect(await parties.listParties(env.DB, g)).toHaveLength(0)
  })

  it('refuses an owner who is already in a party', async () => {
    const g = guild()
    await makeParty(g)
    await modalSubmit(g, OWNER, 'party_create', {})
    expect(lastReply()).toContain('already in party')
  })

  it('reads the rules toggle back from the custom_id', async () => {
    const g = guild()
    // Gated by default here, so only the explicit 'norules' leaves it open.
    await saveRulesGate(env.DB, g, { enabled: true, defaultRequired: true })
    await modalSubmit(g, OWNER, 'party_create;norules', { name: 'Open door' })
    expect((await parties.listParties(env.DB, g))[0]).toMatchObject({ name: 'Open door', rulesRequired: false })
  })
})

describe('edit modal', () => {
  it('opens prefilled, with the party ID in the custom_id', async () => {
    const g = guild()
    await makeParty(g)
    await parties.updateParty(env.DB, g, 'RTR001', { requesterId: OWNER, voiceChannelId: '770000000000000009' })
    const { body } = await command(g, OWNER, 'edit')
    expect(body.type).toBe(9)
    expect(body.data.custom_id).toBe('party_edit;RTR001')
    const [name, , capacity, game, voice] = body.data.components
    expect(name.component).toMatchObject({ custom_id: 'name', value: 'Router', required: true })
    expect(capacity.component.value).toBe('5')
    expect(game.component.options.find((o: any) => o.default).value).toBe('Other')
    expect(voice.component.default_values).toEqual([{ id: '770000000000000009', type: 'channel' }])
  })

  it('carries rules:False in the custom_id', async () => {
    const g = guild()
    await makeParty(g)
    await saveRulesGate(env.DB, g, { enabled: true })
    const { body } = await command(g, OWNER, 'edit', [{ name: 'rules', value: false }])
    expect(body.data.custom_id).toBe('party_edit;RTR001;norules')
  })

  it('lets the owner update the party', async () => {
    const g = guild()
    await makeParty(g)
    const { body } = await modalSubmit(g, OWNER, 'party_edit;RTR001', { name: 'Renamed', capacity: '8', voice: '770000000000000003' })
    expect(body).toEqual({ type: 5, data: { flags: 64 } })
    expect(await parties.getParty(env.DB, g, 'RTR001')).toMatchObject({ name: 'Renamed', maxSize: 8, voiceChannelId: '770000000000000003' })
    expect(lastReply()).toContain('Party updated')
  })

  it('refuses anyone else, and a cap below the member count', async () => {
    const g = guild()
    await makeParty(g)
    await modalSubmit(g, OTHER, 'party_edit;RTR001', { name: 'Hijacked', capacity: '8' })
    expect(lastReply()).toContain('Only the party owner')
    await parties.joinParty(env.DB, g, 'RTR001', { userId: OTHER, username: OTHER, displayName: 'Other' })
    await modalSubmit(g, OWNER, 'party_edit;RTR001', { name: 'Router', capacity: '1' })
    expect((await parties.getParty(env.DB, g, 'RTR001'))!.maxSize).toBe(5)
  })

  it('applies the rules toggle from the custom_id', async () => {
    const g = guild()
    await parties.createParty(env.DB, {
      id: 'RTR002', guildId: g, name: 'Gated', description: '', game: 'Other',
      owner: { userId: OWNER, username: OWNER, displayName: 'Owner' }, maxSize: 5, rulesRequired: true,
    })
    await modalSubmit(g, OWNER, 'party_edit;RTR002;norules', { name: 'Gated', capacity: '5' })
    expect((await parties.getParty(env.DB, g, 'RTR002'))!.rulesRequired).toBe(false)
  })
})

describe('/party host', () => {
  const HOST = '961000000000000009'
  const host = (id = HOST) => ({ user: { id, username: `user${id.slice(-1)}` }, permissions: '32' })  // Manage Server
  const VOICE = '770000000000000001'
  const POST_IN = '760000000000000042'
  const channelsOk = () => {
    respond = call => call.url.endsWith('/channels') && call.method === 'GET'
      ? Response.json([{ id: VOICE, type: 2 }, { id: POST_IN, type: 0 }, { id: '760000000000000001', type: 0 }])
      : Response.json({ id: 'posted', channel_id: 'chan' })
  }
  const hostCommand = (g: string, who = host(), options: Array<{ name: string; value: unknown }> = []) =>
    send({ type: 2, guild_id: g, channel_id: '760000000000000001', member: who, data: { name: 'party', options: [{ type: 1, name: 'host', options }] } })
  const hostSubmit = (g: string, templateId: string, fields: { name?: string; description?: string; mode?: string | null; voice?: string }, who = host()) =>
    send({
      type: 5, guild_id: g, channel_id: '760000000000000001', member: who,
      data: {
        custom_id: `party_host;${templateId}`,
        components: [
          text('name', fields.name ?? ''), text('description', fields.description ?? ''),
          { type: 18, component: { type: 21, custom_id: 'host-mode', value: fields.mode ?? null } },
          pick(8, 'voice-channel', fields.voice),
        ],
      },
    })
  const template = async (g: string, raw: Record<string, unknown>) => {
    const made = await createTemplate(env.DB, g, { label: 'NA Customs', game: 'Other', maxSize: 10, ...raw })
    if (!made.ok) throw new Error(made.error)
    return made.template
  }

  it('is for hosts only', async () => {
    const g = guild()
    await template(g, {})
    const { body } = await hostCommand(g, member(OTHER))
    expect(body.data.content).toContain('Only hosts')
  })

  it('says how to add templates when there are none', async () => {
    const { body } = await hostCommand(guild())
    expect(body.data.content).toContain('no party templates')
  })

  it('opens the default template prefilled, with {host} filled in', async () => {
    const g = guild()
    await template(g, { label: 'Other one' })
    const t = await template(g, { name: "{host}'s NA Customs", description: 'Self-organize!', hostMode: 'unclaimed', isDefault: true, voiceChannelId: VOICE })
    const { body } = await hostCommand(g)
    expect(body.type).toBe(9)
    expect(body.data.custom_id).toBe(`party_host;${t.id}`)
    expect(body.data.title).toBe('Start: NA Customs')
    const [name, description, mode, voice] = body.data.components
    expect(name.component).toMatchObject({ custom_id: 'name', value: "user9's NA Customs" })
    expect(description.component).toMatchObject({ custom_id: 'description', value: 'Self-organize!' })
    expect(mode.component.type).toBe(21)
    expect(mode.component.options.find((o: any) => o.default).value).toBe('unclaimed')
    expect(voice.component).toMatchObject({ type: 8, required: false, min_values: 0, default_values: [{ id: VOICE, type: 'channel' }] })
  })

  it('uses the only template when none is marked default, and asks when there are several', async () => {
    const g = guild()
    await template(g, {})
    expect((await hostCommand(g)).body.type).toBe(9)
    await template(g, { label: 'ARAM' })
    expect((await hostCommand(g)).body.data.content).toContain('Pick a template')
    expect((await hostCommand(g, host(), [{ name: 'template', value: 'aram' }])).body.type).toBe(9)
    expect((await hostCommand(g, host(), [{ name: 'template', value: 'nope' }])).body.data.content).toContain('no template called')
  })

  it('posts the party unclaimed in the template channel, with its banlist', async () => {
    const g = guild()
    channelsOk()
    const t = await template(g, { hostMode: 'unclaimed', channelId: POST_IN, banlist: 'Yuumi\nTeemo', maxSize: 8 })
    const { body } = await hostSubmit(g, t.id, { name: "user9's NA Customs", mode: 'unclaimed', voice: VOICE })
    expect(body).toEqual({ type: 5, data: { flags: 64 } })
    const [party] = await parties.listParties(env.DB, g)
    expect(party).toMatchObject({ name: "user9's NA Customs", ownerId: '', maxSize: 8, voiceChannelId: VOICE, members: [] })
    expect(party!.banlist).toBeDefined()
    expect(calls.some(c => c.method === 'POST' && c.url.includes(`/channels/${POST_IN}/messages`))).toBe(true)
    expect(lastReply()).toContain('unclaimed')
    // Nothing but the party message and the private reply: no DMs.
    expect(calls.some(c => c.url.includes('/users/@me/channels'))).toBe(false)
  })

  it('makes the host the owner when they pick Me, posting where the command ran', async () => {
    const g = guild()
    channelsOk()
    const t = await template(g, { name: '{host} hosts', hostMode: 'unclaimed' })
    await hostSubmit(g, t.id, { mode: 'runner' })
    const [party] = await parties.listParties(env.DB, g)
    expect(party).toMatchObject({ name: 'user9 hosts', ownerId: HOST })
    expect(party!.voiceChannelId).toBeUndefined()
    expect(calls.some(c => c.method === 'POST' && c.url.includes('/channels/760000000000000001/messages'))).toBe(true)
    // Already in a party now, so a second one as owner is refused.
    await hostSubmit(g, t.id, { mode: 'runner' })
    expect(lastReply()).toContain('already in party')
  })

  it('refuses a template deleted while the modal was open', async () => {
    await hostSubmit(guild(), 'GONE01', { mode: 'unclaimed' })
    expect(lastReply()).toContain('deleted')
  })

  it('autocompletes templates by label, marking the default', async () => {
    const g = guild()
    const t = await template(g, { isDefault: true })
    await template(g, { label: 'ARAM' })
    const { body } = await send({
      type: 4, guild_id: g, member: host(),
      data: { name: 'party', options: [{ type: 1, name: 'host', options: [{ type: 3, name: 'template', value: 'na', focused: true }] }] },
    })
    expect(body.data.choices).toEqual([{ name: 'NA Customs (default)', value: t.id }])
  })
})
