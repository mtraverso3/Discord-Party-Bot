import { env } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { canBump, enabledGames, gameAllowed, getGuildSettings, guildGames, sanitizeSettings, saveGuildSettings, SETTINGS_DEFAULTS } from '../src/store/settings'
import { BUILTIN_GAMES, GAME_NAME_MAX, resolveGameName } from '../src/lib/games'
import { appendAudit, getAudit } from '../src/store/audit'
import { IGN_MAX, findUserIdByRiotId, getIgnMap, getUserProfile, saveUserIgn } from '../src/store/profiles'
import { randomId } from '../src/lib/id'
import { timingSafeEqual } from '../src/lib/jwt'
import { createModalRules, parseEditModalValue, readModalFields } from '../src/lib/modal'
import { checkFollowups } from '../src/lib/followup'
import {
  createTemplate, deleteTemplate, getTemplate, getTemplates,
  findTemplate, pickHostTemplate, sanitizeTemplateInput, updateTemplate,
} from '../src/store/templates'
import { expandHostName } from '../src/lib/spawn'

describe('settings', () => {
  it('clamps numbers and filters unknown disabled games', () => {
    const s = sanitizeSettings({ maxParties: 999, defaultCap: 0, disabledGames: ['Valorant', 'NotAGame', 42, 'Valorant'] })
    expect(s.maxParties).toBe(SETTINGS_DEFAULTS.maxParties)
    expect(s.defaultCap).toBe(SETTINGS_DEFAULTS.defaultCap)
    expect(s.disabledGames).toEqual(['Valorant'])
  })

  it('cleans custom games: trimmed, deduped, never shadowing a built-in', () => {
    const s = sanitizeSettings({
      customGames: ['  Deadlock  ', 'deadlock', 'lol na', '', 42, 'Rocket\u0000 League', 'x'.repeat(80)],
      disabledGames: ['Deadlock'],
    })
    expect(s.customGames).toEqual(['Deadlock', 'Rocket League', 'x'.repeat(GAME_NAME_MAX)])
    expect(s.disabledGames).toEqual(['Deadlock'])
    expect(sanitizeSettings({ customGames: 'nope' }).customGames).toEqual([])
  })

  it('lists built-ins, then custom games, with Other last', () => {
    const s = { ...SETTINGS_DEFAULTS, customGames: ['Deadlock'] }
    const all = guildGames(s)
    expect(all.slice(0, 3)).toEqual(['LoL NA', 'LoL EUW', 'LoL PBE'])
    expect(all.at(-2)).toBe('Deadlock')
    expect(all.at(-1)).toBe('Other')
    expect(all).toHaveLength(BUILTIN_GAMES.length + 1)
  })

  it('every known game is allowed unless switched off', () => {
    expect(gameAllowed(SETTINGS_DEFAULTS, 'Valorant')).toBe(true)
    expect(gameAllowed(SETTINGS_DEFAULTS, 'NotAGame')).toBe(false)
    expect(gameAllowed({ ...SETTINGS_DEFAULTS, disabledGames: ['Valorant'] }, 'Valorant')).toBe(false)
    expect(gameAllowed({ ...SETTINGS_DEFAULTS, customGames: ['Deadlock'] }, 'Deadlock')).toBe(true)
    expect(enabledGames({ ...SETTINGS_DEFAULTS, disabledGames: ['Other'] })).not.toContain('Other')
  })

  it('resolves typed game names case-insensitively', () => {
    const s = { ...SETTINGS_DEFAULTS, customGames: ['Deadlock'] }
    expect(resolveGameName(s, '  lol euw ')).toBe('LoL EUW')
    expect(resolveGameName(s, 'DEADLOCK')).toBe('Deadlock')
    expect(resolveGameName(s, 'Nope')).toBeNull()
  })

  it('falls back to defaults for guilds with no stored settings', async () => {
    expect(await getGuildSettings(env.DB, 'g-none')).toEqual(SETTINGS_DEFAULTS)
  })

  it('round-trips through the database', async () => {
    const s = { maxParties: 5, defaultCap: 4, customGames: ['Deadlock'], disabledGames: ['Other'], clientInviters: ['123456789012345678'], partyBumpers: ['234567890123456789'], claimPolicy: 'hosts' as const, hostPolicy: 'anyone' as const }
    await saveGuildSettings(env.DB, 'g1', s)
    expect(await getGuildSettings(env.DB, 'g1')).toEqual(s)
    // and an update overwrites, not duplicates
    await saveGuildSettings(env.DB, 'g1', { ...s, maxParties: 7 })
    expect((await getGuildSettings(env.DB, 'g1')).maxParties).toBe(7)
  })

  it('keeps /party host to hosts unless set to anyone', () => {
    expect(sanitizeSettings({}).hostPolicy).toBe('hosts')
    expect(sanitizeSettings({ hostPolicy: 'anyone' }).hostPolicy).toBe('anyone')
    expect(sanitizeSettings({ hostPolicy: 'everyone!' }).hostPolicy).toBe('hosts')
  })

  it('sanitizes client inviters to unique valid Discord IDs', () => {
    const s = sanitizeSettings({ clientInviters: ['123456789012345678', '123456789012345678', 'not-an-id', 42, '12'] })
    expect(s.clientInviters).toEqual(['123456789012345678'])
    expect(sanitizeSettings({}).clientInviters).toEqual([])
    expect(sanitizeSettings({ clientInviters: 'nope' }).clientInviters).toEqual([])
  })

  it('sanitizes party bumpers to unique valid Discord IDs', () => {
    const s = sanitizeSettings({ partyBumpers: ['123456789012345678', '123456789012345678', 'not-an-id', 42, '12'] })
    expect(s.partyBumpers).toEqual(['123456789012345678'])
    expect(sanitizeSettings({}).partyBumpers).toEqual([])
    expect(sanitizeSettings({ partyBumpers: 'nope' }).partyBumpers).toEqual([])
  })

  it('canBump allows the owner and designated bumpers only', () => {
    const settings = { ...SETTINGS_DEFAULTS, partyBumpers: ['bumper'] }
    expect(canBump(settings, { ownerId: 'owner' }, 'owner')).toBe(true)
    expect(canBump(settings, { ownerId: 'owner' }, 'bumper')).toBe(true)
    expect(canBump(settings, { ownerId: 'owner' }, 'rando')).toBe(false)
    expect(canBump(SETTINGS_DEFAULTS, { ownerId: 'owner' }, 'rando')).toBe(false)
  })
})

describe('party templates', () => {
  it('clamps cap, filters unknown games, and trims fields', () => {
    const t = sanitizeTemplateInput({
      label: '  Friday ARAM  ', name: 'x'.repeat(200), game: 'NotAGame',
      maxSize: 999, description: 'd', voiceChannelId: '', banlist: '  Ahri\nZed  ',
    }, guildGames(SETTINGS_DEFAULTS))
    expect(t.label).toBe('Friday ARAM')
    expect(t.name.length).toBe(100)
    expect(t.game).toBe('Other')
    expect(t.maxSize).toBe(10)
    expect(t.voiceChannelId).toBeUndefined()
    expect(t.banlist).toBe('Ahri\nZed')
  })

  it('rejects a template without a label', async () => {
    const res = await createTemplate(env.DB, 'gt', { label: '   ', game: 'Valorant' })
    expect(res.ok).toBe(false)
  })

  it('creates, lists, fetches, updates, and deletes', async () => {
    const created = await createTemplate(env.DB, 'gt2', {
      label: 'Inhouse', name: 'Inhouse 5s', game: 'Valorant', maxSize: 10,
    })
    expect(created.ok).toBe(true)
    const id = (created as any).template.id

    expect(await getTemplates(env.DB, 'gt2')).toHaveLength(1)
    expect((await getTemplate(env.DB, 'gt2', id))!.label).toBe('Inhouse')

    const updated = await updateTemplate(env.DB, 'gt2', id, { label: 'Inhouse v2', game: 'Overwatch', maxSize: 6 })
    expect(updated.ok).toBe(true)
    const after = (await getTemplate(env.DB, 'gt2', id))!
    expect(after.label).toBe('Inhouse v2')
    expect(after.game).toBe('Overwatch')
    expect(after.maxSize).toBe(6)

    expect(await deleteTemplate(env.DB, 'gt2', id)).toBe(true)
    expect(await deleteTemplate(env.DB, 'gt2', id)).toBe(false)
    expect(await getTemplates(env.DB, 'gt2')).toHaveLength(0)
  })

  it('keeps at most one default template per guild, and reads host settings', async () => {
    const a = await createTemplate(env.DB, 'gt4', { label: 'A', isDefault: true, hostMode: 'unclaimed', channelId: '123' })
    const b = await createTemplate(env.DB, 'gt4', { label: 'B', hostMode: 'bogus' })
    if (!a.ok || !b.ok) throw new Error('create failed')
    expect(a.template).toMatchObject({ isDefault: true, hostMode: 'unclaimed', channelId: '123' })
    expect(b.template).toMatchObject({ isDefault: false, hostMode: 'runner' })
    expect(b.template.channelId).toBeUndefined()

    await updateTemplate(env.DB, 'gt4', b.template.id, { label: 'B', isDefault: true })
    const list = await getTemplates(env.DB, 'gt4')
    expect(list.filter(t => t.isDefault).map(t => t.label)).toEqual(['B'])
    expect(pickHostTemplate(list)!.label).toBe('B')
    expect(findTemplate(list, 'a')!.id).toBe(a.template.id)
    expect(findTemplate(list, b.template.id)!.label).toBe('B')

    // Another guild's default is untouched.
    await createTemplate(env.DB, 'gt5', { label: 'C', isDefault: true })
    expect((await getTemplates(env.DB, 'gt4')).filter(t => t.isDefault)).toHaveLength(1)
    expect(pickHostTemplate([])).toBeNull()
  })

  it('fills {host} in a title, or drops it when nobody hosts', () => {
    expect(expandHostName("{host}'s NA Customs", 'Ana')).toBe("Ana's NA Customs")
    expect(expandHostName("{host}'s NA Customs", undefined)).toBe('NA Customs')
    expect(expandHostName('Plain', undefined)).toBe('Plain')
  })

  it('updating a missing template fails', async () => {
    const res = await updateTemplate(env.DB, 'gt3', 'nope', { label: 'x' })
    expect(res.ok).toBe(false)
  })
})

describe('audit log', () => {
  it("stores newest entries first and pages 200 at a time", async () => {
    for (let i = 0; i < 205; i++) {
      await appendAudit(env.DB, 'g1', { ts: i, email: 'a@b.c', method: 'POST', path: `/n/${i}` })
    }
    const log = await getAudit(env.DB, 'g1')
    expect(log).toHaveLength(200)
    expect(log[0]!.path).toBe('/n/204')
    expect(log[199]!.path).toBe('/n/5')
  })

  it('trims per guild, not globally', async () => {
    await appendAudit(env.DB, 'g-a', { ts: 1, method: 'POST', path: '/a' })
    for (let i = 0; i < 201; i++) {
      await appendAudit(env.DB, 'g-b', { ts: i, method: 'POST', path: `/b/${i}` })
    }
    expect(await getAudit(env.DB, 'g-a')).toHaveLength(1)
    expect(await getAudit(env.DB, 'g-b')).toHaveLength(200)
  })
})

describe('party IDs', () => {
  it('generates 6-char uppercase alphanumeric IDs', () => {
    for (let i = 0; i < 50; i++) expect(randomId()).toMatch(/^[0-9A-Z]{6}$/)
  })
})

describe('user profiles and Riot ID lookup', () => {
  it('stores IGNs per game and clears them on empty input', async () => {
    await saveUserIgn(env.DB, 'u1', 'Valorant', 'Shooty#NA1')
    await saveUserIgn(env.DB, 'u1', 'Other', 'just-me')
    expect((await getUserProfile(env.DB, 'u1')).igns).toEqual({ Valorant: 'Shooty#NA1', Other: 'just-me' })

    await saveUserIgn(env.DB, 'u1', 'Other', '  ')
    expect((await getUserProfile(env.DB, 'u1')).igns).toEqual({ Valorant: 'Shooty#NA1' })
  })

  it('caps stored IGNs at IGN_MAX', async () => {
    await saveUserIgn(env.DB, 'u-long', 'Other', 'y'.repeat(IGN_MAX + 50))
    expect((await getUserProfile(env.DB, 'u-long')).igns.Other).toBe('y'.repeat(IGN_MAX))
  })

  it('reverse-resolves Riot IDs case-insensitively with tag wildcards', async () => {
    await saveUserIgn(env.DB, 'u-tagged', 'LoL NA', 'Faker#KR1')
    await saveUserIgn(env.DB, 'u-untagged', 'LoL NA', 'Chovy')

    // Exact match, any casing.
    expect(await findUserIdByRiotId(env.DB, 'LoL NA', 'faker', 'kr1')).toBe('u-tagged')
    // Wrong tag → no match for a tagged registration.
    expect(await findUserIdByRiotId(env.DB, 'LoL NA', 'Faker', 'NA1')).toBeNull()
    // Untagged registration matches any tagline.
    expect(await findUserIdByRiotId(env.DB, 'LoL NA', 'CHOVY', 'KR2')).toBe('u-untagged')
    // Different game → no crossover.
    expect(await findUserIdByRiotId(env.DB, 'Valorant', 'Faker', 'KR1')).toBeNull()
  })

  it('re-registering an IGN moves the reverse index', async () => {
    await saveUserIgn(env.DB, 'u2', 'LoL NA', 'OldName#NA1')
    await saveUserIgn(env.DB, 'u2', 'LoL NA', 'NewName#NA1')
    expect(await findUserIdByRiotId(env.DB, 'LoL NA', 'OldName', 'NA1')).toBeNull()
    expect(await findUserIdByRiotId(env.DB, 'LoL NA', 'NewName', 'NA1')).toBe('u2')
  })

  it('bulk-fetches IGNs for more users than D1 allows bound parameters', async () => {
    const ids = Array.from({ length: 150 }, (_, i) => `bulk-${i}`)
    await saveUserIgn(env.DB, 'bulk-7', 'Valorant', 'Seven')
    await saveUserIgn(env.DB, 'bulk-149', 'Valorant', 'Last')
    expect(await getIgnMap(env.DB, ids, 'Valorant')).toEqual({ 'bulk-7': 'Seven', 'bulk-149': 'Last' })
  })
})

describe('modal submit parsing', () => {
  it("reads text inputs and the first pick of each select from discord-hono's c.var", () => {
    expect(readModalFields({
      name: 'My Party', description: 'desc', capacity: '10',
      game: ['Valorant'], 'voice-channel': ['123'],
    })).toEqual({ name: 'My Party', description: 'desc', capacity: '10', game: 'Valorant', voiceChannelId: '123' })
  })

  it('returns empty strings for missing fields and empty selects', () => {
    expect(readModalFields({ game: [] })).toEqual({
      name: '', description: '', capacity: '', game: '', voiceChannelId: '',
    })
  })

  it('reads the rules toggle and party ID back out of the custom_value', () => {
    expect(createModalRules(undefined)).toBeUndefined()
    expect(createModalRules('')).toBeUndefined()
    expect(createModalRules('rules')).toBe(true)
    expect(createModalRules('norules')).toBe(false)
    expect(parseEditModalValue('ABC123')).toEqual({ partyId: 'ABC123', rulesRequired: undefined })
    expect(parseEditModalValue('ABC123;rules')).toEqual({ partyId: 'ABC123', rulesRequired: true })
    expect(parseEditModalValue('ABC123;norules')).toEqual({ partyId: 'ABC123', rulesRequired: false })
  })
})

describe('timingSafeEqual', () => {
  it('compares strings of any length', async () => {
    expect(await timingSafeEqual('secret', 'secret')).toBe(true)
    expect(await timingSafeEqual('secret', 'secreT')).toBe(false)
    expect(await timingSafeEqual('secret', 'a much longer string')).toBe(false)
    expect(await timingSafeEqual('', '')).toBe(true)
  })
})

describe('checkFollowups', () => {
  it('retries a short rate limit once and returns the retry', async () => {
    const send = vi.fn<(data?: unknown) => Promise<Response>>()
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '0' } }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }))
    const c = checkFollowups({ followup: send }, 'test')
    const res = await c.followup({ content: 'hi' })
    expect(send).toHaveBeenCalledTimes(2)
    expect(res.status).toBe(200)
  })

  it('logs a rejected reply with its status and body', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const c = checkFollowups({ followup: async (_data?: unknown) => new Response('Unknown Webhook', { status: 404 }) }, 'party ign')
    const res = await c.followup({ content: 'hi' })
    expect(res.status).toBe(404)
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ label: 'party ign', status: 404, body: 'Unknown Webhook' }))
    error.mockRestore()
  })
})
