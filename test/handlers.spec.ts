import { env } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleBanlistModal } from '../src/commands/party'
import { handleAwayButton, handleHelpPage, handleLeaveButton } from '../src/components/buttons'
import * as parties from '../src/store/parties'

let seq = 0
const guild = () => String(900000000000000000n + BigInt(++seq))
const OWNER = '910000000000000001'
const OTHER = '910000000000000002'

let replies: string[]
const original = globalThis.fetch
beforeEach(() => {
  replies = []
  globalThis.fetch = vi.fn(async (input: any, init?: any) => {
    if (String(input).includes('/webhooks/')) replies.push(JSON.parse(init.body).content)
    return Response.json({ id: 'posted', channel_id: 'chan' })
  }) as any
})
afterEach(() => { globalThis.fetch = original })

const member = (id: string) => ({ user: { id, username: id } })

async function makeParty(g: string, maxSize = 5) {
  const created = await parties.createParty(env.DB, {
    id: 'HND001', guildId: g, name: 'Handlers', description: '', game: 'Other',
    owner: { userId: OWNER, username: OWNER, displayName: 'Owner' }, maxSize,
  })
  if (!created.ok) throw new Error(created.message)
  return created.party
}

/** A discord-hono component/modal context, recording what it sent. */
function context(g: string, who: string, customId: string, values: Record<string, string> = {}) {
  const sent: any[] = []
  const c: any = {
    env,
    interaction: { guild_id: g, data: { custom_id: 'test' }, member: member(who) },
    ref: { custom_value: customId },
    var: values,
    followup: (p: any) => { sent.push(p); return p },
    res: (p: any) => { sent.push(p); return p },
  }
  c.update = () => c
  c.flags = () => c
  c.resDefer = async (fn: any) => fn(c)
  return { c, sent }
}

describe('party buttons', () => {
  it('Leave removes a member and tells the owner to disband instead', async () => {
    const g = guild()
    await makeParty(g)
    await parties.joinParty(env.DB, g, 'HND001', { userId: OTHER, username: OTHER, displayName: 'Other' })

    const leave = context(g, OTHER, 'HND001')
    await handleLeaveButton(leave.c)
    expect(leave.sent.at(-1).content).toContain('You left')
    expect((await parties.getParty(env.DB, g, 'HND001'))!.members.map(m => m.userId)).toEqual([OWNER])

    const owner = context(g, OWNER, 'HND001')
    await handleLeaveButton(owner.c)
    expect(owner.sent.at(-1).content).toContain('disband')
  })

  it('Away toggles the away marker for members only', async () => {
    const g = guild()
    await makeParty(g)
    const away = context(g, OWNER, 'HND001')
    await handleAwayButton(away.c)
    expect((await parties.getParty(env.DB, g, 'HND001'))!.members[0]!.away).toBe(true)
    await handleAwayButton(away.c)
    expect((await parties.getParty(env.DB, g, 'HND001'))!.members[0]!.away).toBeUndefined()

    const outsider = context(g, OTHER, 'HND001')
    await handleAwayButton(outsider.c)
    expect(outsider.sent.at(-1).content).toContain('Join first')
  })

  it('a button for a party that is gone says so', async () => {
    const gone = context(guild(), OTHER, 'NOPE01')
    await handleLeaveButton(gone.c)
    expect(gone.sent.at(-1).content).toContain('no longer exists')
  })

  it('help pages stay within range', async () => {
    const { c, sent } = context(guild(), OTHER, '99')
    await handleHelpPage(c)
    expect(sent.at(-1).embeds[0].footer.text).toContain('Page 3 / 3')
  })
})

describe('banlist modal', () => {
  it('lets the owner set a banlist, assigned to members in order', async () => {
    const g = guild()
    await makeParty(g)
    const { c, sent } = context(g, OWNER, 'HND001', { banlist: 'Ahri\n\nZed\n' })
    await handleBanlistModal(c)
    expect(sent.at(-1).content).toContain('2 entries')
    expect((await parties.getParty(env.DB, g, 'HND001'))!.banlist!.assignments[OWNER]).toBe('Ahri')
  })

  it('refuses anyone but the owner', async () => {
    const g = guild()
    await makeParty(g)
    const { c, sent } = context(g, OTHER, 'HND001', { banlist: 'Ahri' })
    await handleBanlistModal(c)
    expect(sent.at(-1).content).toContain("Only the party's host")
  })
})
