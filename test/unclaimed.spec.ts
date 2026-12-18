import { env } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as parties from '../src/store/parties'
import * as history from '../src/store/history'
import { canBump, canClaim, getGuildSettings, saveGuildSettings, SETTINGS_DEFAULTS } from '../src/store/settings'
import { buildPartyComponents, buildPartyEmbed } from '../src/lib/embeds'
import { handleClaimButton, handleHandoffSelect } from '../src/components/buttons'
import { parseCreateModalValue } from '../src/lib/modal'
import { addAdmin } from '../src/store/adminAuth'

let seq = 0
const guild = () => String(800000000000000000n + BigInt(++seq))
const user = (id: string) => ({ userId: id, username: `${id}_un`, displayName: id.toUpperCase() })

const HOST = '810000000000000001'
const A = '810000000000000002'
const B = '810000000000000003'
const C = '810000000000000004'
const MANAGE_GUILD = String(0x20)

/** An unclaimed party, posted by HOST, with `members` already in it. */
async function unclaimedParty(g: string, maxSize = 3, members: string[] = []) {
  const created = await parties.createParty(env.DB, {
    id: 'UNC001', guildId: g, name: 'Friday Arena', description: 'Bring snacks', game: 'Other',
    owner: null, createdBy: HOST, maxSize,
  })
  if (!created.ok) throw new Error(created.message)
  for (const id of members) await parties.joinParty(env.DB, g, 'UNC001', user(id))
  return (await parties.getParty(env.DB, g, 'UNC001'))!
}

describe('unclaimed parties in the store', () => {
  it('creates a party with no owner and nobody in it', async () => {
    const g = guild()
    const party = await unclaimedParty(g)
    expect(parties.isUnclaimed(party)).toBe(true)
    expect(party.ownerId).toBe('')
    expect(party.createdBy).toBe(HOST)
    expect(party.members).toEqual([])
    // The poster isn't locked into it: they can still be in another party.
    expect(await parties.getUserPartyId(env.DB, g, HOST)).toBeNull()

    const [session] = await history.listSessions(env.DB, g)
    expect(session!.ownerId).toBe('')
    const events = await history.getSessionEvents(env.DB, session!.historyId)
    expect(events[0]).toMatchObject({ event: 'created', userId: HOST, detail: { unclaimed: true } })
  })

  it('lets anyone join, and refuses to close', async () => {
    const g = guild()
    await unclaimedParty(g, 3, [A])
    const closed = await parties.closeParty(env.DB, g, 'UNC001', parties.UNCLAIMED)
    expect(closed.status).toBe('unclaimed')
    // A member is not the owner, so owner actions stay refused.
    expect((await parties.closeParty(env.DB, g, 'UNC001', A)).status).toBe('unauthorized')
    expect((await parties.disbandParty(env.DB, g, 'UNC001', A)).status).toBe('unauthorized')
  })

  it('a member claiming keeps their slot and gets the crown', async () => {
    const g = guild()
    await unclaimedParty(g, 3, [A, B])
    const result = await parties.claimParty(env.DB, g, 'UNC001', user(B))
    expect(result.status).toBe('claimed')
    expect(result.joined).toBe(false)
    expect(result.data!.ownerId).toBe(B)
    expect(result.data!.members.map(m => m.userId)).toEqual([A, B])

    const [session] = await history.listSessions(env.DB, g)
    expect(session!.ownerId).toBe(B)
    const events = await history.getSessionEvents(env.DB, session!.historyId)
    expect(events.map(e => e.event)).toContain('claimed')
  })

  it('an outsider claiming is added, if there is room', async () => {
    const g = guild()
    await unclaimedParty(g, 3, [A])
    const result = await parties.claimParty(env.DB, g, 'UNC001', user(C))
    expect(result.status).toBe('claimed')
    expect(result.joined).toBe(true)
    expect(result.data!.members.map(m => m.userId)).toEqual([A, C])
  })

  it('an outsider cannot claim a full party', async () => {
    const g = guild()
    await unclaimedParty(g, 2, [A, B])
    const result = await parties.claimParty(env.DB, g, 'UNC001', user(C))
    expect(result.status).toBe('full')
    expect(parties.isUnclaimed((await parties.getParty(env.DB, g, 'UNC001'))!)).toBe(true)
  })

  it('someone in another party must leave it first', async () => {
    const g = guild()
    await unclaimedParty(g)
    await parties.createParty(env.DB, {
      id: 'OTHER1', guildId: g, name: 'Other', description: '', game: 'Other', owner: user(C), maxSize: 3,
    })
    expect((await parties.claimParty(env.DB, g, 'UNC001', user(C))).status).toBe('in_other_party')
  })

  it('only one of two claims wins', async () => {
    const g = guild()
    await unclaimedParty(g, 5)
    const [first, second] = await Promise.all([
      parties.claimParty(env.DB, g, 'UNC001', user(A)),
      parties.claimParty(env.DB, g, 'UNC001', user(B)),
    ])
    const statuses = [first.status, second.status].sort()
    expect(statuses).toEqual(['already_claimed', 'claimed'])
    const after = (await parties.getParty(env.DB, g, 'UNC001'))!
    // The loser was not added as a side effect of the lost race.
    expect(after.members).toHaveLength(1)
    expect(after.members[0]!.userId).toBe(after.ownerId)
  })

  it('a claimed party can no longer be claimed', async () => {
    const g = guild()
    await unclaimedParty(g, 3, [A])
    await parties.claimParty(env.DB, g, 'UNC001', user(A))
    expect((await parties.claimParty(env.DB, g, 'UNC001', user(B))).status).toBe('already_claimed')
  })

  it('can be handed to a member, which counts as a claim', async () => {
    const g = guild()
    await unclaimedParty(g, 2, [A, B])
    const result = await parties.promoteOwner(env.DB, g, 'UNC001', parties.UNCLAIMED, B)
    expect(result.data!.ownerId).toBe(B)
    const [session] = await history.listSessions(env.DB, g)
    const events = await history.getSessionEvents(env.DB, session!.historyId)
    expect(events.at(-1)!.event).toBe('claimed')
  })

  it('auto-disbands after the unclaimed timeout, not the solo one', async () => {
    const g = guild()
    await unclaimedParty(g)
    const age = async (ms: number) => env.DB.prepare('UPDATE parties SET last_activity_at = ?3 WHERE guild_id = ?1 AND id = ?2')
      .bind(g, 'UNC001', Date.now() - ms).run()

    await age(parties.INACTIVITY_SOLO_MS + 60_000)
    let swept = await parties.sweepInactiveParties(env.DB)
    expect(swept.some(s => s.party.guildId === g)).toBe(false)

    await age(parties.INACTIVITY_UNCLAIMED_MS + 60_000)
    swept = await parties.sweepInactiveParties(env.DB)
    expect(swept.find(s => s.party.guildId === g)?.thresholdMs).toBe(parties.INACTIVITY_UNCLAIMED_MS)
  })
})

describe('claim policy', () => {
  const party = { members: [{ userId: A }], queue: [{ userId: B }] }
  const withPolicy = (claimPolicy: 'anyone' | 'members' | 'hosts') => ({ ...SETTINGS_DEFAULTS, claimPolicy })

  it('defaults to anyone', async () => {
    expect((await getGuildSettings(env.DB, guild())).claimPolicy).toBe('anyone')
    expect(canClaim(withPolicy('anyone'), party, C, false)).toBe(true)
  })

  it('members: people in the party (members or queued), and hosts', () => {
    expect(canClaim(withPolicy('members'), party, A, false)).toBe(true)
    expect(canClaim(withPolicy('members'), party, B, false)).toBe(true)
    expect(canClaim(withPolicy('members'), party, C, false)).toBe(false)
    expect(canClaim(withPolicy('members'), party, C, true)).toBe(true)
  })

  it('hosts: hosts only', () => {
    expect(canClaim(withPolicy('hosts'), party, A, false)).toBe(false)
    expect(canClaim(withPolicy('hosts'), party, C, true)).toBe(true)
  })

  it('any member may bump an unclaimed party', () => {
    expect(canBump(SETTINGS_DEFAULTS, { ownerId: '' }, A)).toBe(true)
    expect(canBump(SETTINGS_DEFAULTS, { ownerId: B }, A)).toBe(false)
  })
})

describe('unclaimed embed', () => {
  it('says nobody is hosting, and offers a Claim button until claimed', async () => {
    const g = guild()
    const party = await unclaimedParty(g, 3, [A])
    const embed = buildPartyEmbed(party)
    expect(embed.footer.text).toContain('· UNCLAIMED ·')
    expect(embed.description).toBe('Bring snacks')
    const host = embed.fields[0]!
    expect(host.name).toBe('Host')
    expect(host.value).toContain('Nobody yet')
    expect(host.value).toContain(`<@${HOST}>`)
    const claim = buildPartyComponents(party)[0]!.components.find((b: any) => b.custom_id === 'party_claim;UNC001')
    expect(claim).toMatchObject({ label: 'Claim' })

    const claimed = (await parties.claimParty(env.DB, g, 'UNC001', user(A))).data!
    expect(buildPartyEmbed(claimed).fields.map(f => f.name)).not.toContain('Host')
    expect(buildPartyComponents(claimed)[0]!.components.map((b: any) => b.custom_id)).not.toContain('party_claim;UNC001')
  })

  it('reads the unclaimed flag back out of the create modal custom_id', () => {
    expect(parseCreateModalValue('rules;unclaimed')).toEqual({ rulesRequired: true, unclaimed: true })
    expect(parseCreateModalValue('unclaimed')).toEqual({ rulesRequired: undefined, unclaimed: true })
    // Modals opened before this change carry only the rules part.
    expect(parseCreateModalValue('norules')).toEqual({ rulesRequired: false, unclaimed: false })
    expect(parseCreateModalValue(undefined)).toEqual({ rulesRequired: undefined, unclaimed: false })
  })
})

describe('Claim button and hand-off picker', () => {
  let posts: any[]
  const original = globalThis.fetch
  beforeEach(() => {
    posts = []
    globalThis.fetch = vi.fn(async (input: any, init?: any) => {
      if (String(input).includes('/messages') && init?.method === 'POST') posts.push(JSON.parse(init.body))
      return Response.json({ id: 'posted', channel_id: 'chan' })
    }) as any
  })
  afterEach(() => { globalThis.fetch = original })

  function context(g: string, who: string, customValue: string, opts: { permissions?: string; values?: string[] } = {}) {
    const sent: any[] = []
    const c: any = {
      env,
      interaction: {
        guild_id: g,
        data: { custom_id: 'test', values: opts.values },
        member: { user: { id: who, username: who }, permissions: opts.permissions ?? '0' },
      },
      ref: { custom_value: customValue },
      var: {},
      followup: (p: any) => { sent.push(p); return p },
    }
    c.flags = () => c
    c.resDefer = async (fn: any) => fn(c)
    return { c, sent }
  }

  async function withEmbed(g: string, maxSize = 3, members: string[] = []) {
    await unclaimedParty(g, maxSize, members)
    await parties.setEmbedMessage(env.DB, g, 'UNC001', 'msg1', 'chan')
  }

  it('claims for whoever presses it, and announces the new host to the members', async () => {
    const g = guild()
    await withEmbed(g, 3, [A])
    const { c, sent } = context(g, B, 'UNC001')
    await handleClaimButton(c)
    expect(sent.at(-1).content).toContain('now hosting')
    expect((await parties.getParty(env.DB, g, 'UNC001'))!.ownerId).toBe(B)

    const announcement = posts.find(p => p.content?.includes('is now hosting'))
    expect(announcement.content).toContain(`<@${B}>`)
    expect(announcement.content).toContain(`<@${A}>`)
    expect(announcement.allowed_mentions.users).toEqual([B, A])
  })

  it('follows the server claim policy, with hosts always allowed', async () => {
    const g = guild()
    await saveGuildSettings(env.DB, g, { ...SETTINGS_DEFAULTS, claimPolicy: 'hosts' })
    await withEmbed(g, 3, [A])

    const refused = context(g, A, 'UNC001')
    await handleClaimButton(refused.c)
    expect(refused.sent.at(-1).content).toContain('Only hosts')
    expect(parties.isUnclaimed((await parties.getParty(env.DB, g, 'UNC001'))!)).toBe(true)

    const manager = context(g, C, 'UNC001', { permissions: MANAGE_GUILD })
    await handleClaimButton(manager.c)
    expect((await parties.getParty(env.DB, g, 'UNC001'))!.ownerId).toBe(C)
  })

  it('counts dashboard admins as hosts', async () => {
    const g = guild()
    await saveGuildSettings(env.DB, g, { ...SETTINGS_DEFAULTS, claimPolicy: 'hosts' })
    await addAdmin(env.DB, { guildId: g, userId: C, displayName: '', addedBy: null })
    await withEmbed(g)
    const { c } = context(g, C, 'UNC001')
    await handleClaimButton(c)
    expect((await parties.getParty(env.DB, g, 'UNC001'))!.ownerId).toBe(C)
  })

  it('offers a host the hand-off picker for a full party, and the picker hands it over', async () => {
    const g = guild()
    await withEmbed(g, 2, [A, B])
    const host = context(g, HOST, 'UNC001', { permissions: MANAGE_GUILD })
    await handleClaimButton(host.c)
    const reply = host.sent.at(-1)
    expect(reply.content).toContain('is full')
    const select = reply.components[0].components[0]
    expect(select.custom_id).toBe('party_handoff;UNC001')
    expect(select.options.map((o: any) => o.value)).toEqual([A, B])

    // Not a host: the picker refuses.
    const sneaky = context(g, A, 'UNC001', { values: [A] })
    await handleHandoffSelect(sneaky.c)
    expect(sneaky.sent.at(-1).content).toContain('Only hosts')

    const pick = context(g, HOST, 'UNC001', { permissions: MANAGE_GUILD, values: [B] })
    await handleHandoffSelect(pick.c)
    expect(pick.sent.at(-1).content).toContain('now hosting')
    expect((await parties.getParty(env.DB, g, 'UNC001'))!.ownerId).toBe(B)
  })

  it('tells a non-host that a full party has to be claimed from inside', async () => {
    const g = guild()
    await withEmbed(g, 2, [A, B])
    const { c, sent } = context(g, C, 'UNC001')
    await handleClaimButton(c)
    expect(sent.at(-1).content).toContain('is full')
    expect(sent.at(-1).components).toBeUndefined()
  })

  it('says so when the party already has a host', async () => {
    const g = guild()
    await withEmbed(g, 3, [A])
    await parties.claimParty(env.DB, g, 'UNC001', user(A))
    const { c, sent } = context(g, B, 'UNC001')
    await handleClaimButton(c)
    expect(sent.at(-1).content).toContain('already has a host')
  })
})
