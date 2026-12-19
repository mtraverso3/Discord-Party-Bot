import { afterEach, describe, expect, it, vi } from 'vitest'
import { log, routeOf, serializeError, withSpan } from '../src/lib/telemetry'
import { getMemberDisplayName } from '../src/lib/discord'

// Logs are exported to Dash0 as they are written, so their shape is what makes
// them filterable: a constant message, IDs as fields, errors with a stack.

afterEach(() => { vi.restoreAllMocks() })

describe('log', () => {
  it('writes one object with the message and fields, skipping undefined ones', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    log.warn('syncEmbed failed', { guildId: 'g1', partyId: 'ABC123', missing: undefined })
    expect(spy).toHaveBeenCalledWith({ message: 'syncEmbed failed', guildId: 'g1', partyId: 'ABC123' })
  })

  it('serializes an error field with its name, message and stack', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    log.error('party command error', { guildId: 'g1', error: new TypeError('boom') })
    const out = spy.mock.calls[0]![0] as any
    expect(out.message).toBe('party command error')
    expect(out.error.name).toBe('TypeError')
    expect(out.error.message).toBe('boom')
    expect(out.error.stack).toContain('boom')
  })

  it('serializes non-Error throwables to a message', () => {
    expect(serializeError('nope')).toEqual({ message: 'nope' })
    expect(serializeError({ code: 1 })).toEqual({ message: '{"code":1}' })
  })
})

describe('routeOf', () => {
  it('collapses snowflakes and party codes so routes group together', () => {
    expect(routeOf('/admin/api/parties/U2EBIV/members/275102069021736961/promote'))
      .toBe('/admin/api/parties/:party/members/:id/promote')
    expect(routeOf('/guilds/159712694671245312/members/496182034721538064'))
      .toBe('/guilds/:id/members/:id')
    expect(routeOf('/admin/api/settings')).toBe('/admin/api/settings')
  })
})

describe('withSpan', () => {
  it('returns the result and rethrows failures unchanged', async () => {
    expect(await withSpan('t', { a: 1 }, async () => 42)).toBe(42)
    const err = new Error('x')
    await expect(withSpan('t', {}, async () => { throw err })).rejects.toBe(err)
  })
})

describe('getMemberDisplayName', () => {
  const realFetch = globalThis.fetch
  afterEach(() => { globalThis.fetch = realFetch })

  it('looks a member up once and serves the name from cache after that', async () => {
    let calls = 0
    globalThis.fetch = vi.fn(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input.url
      if (!String(url).includes('discord.com')) return realFetch(input, init)
      calls++
      return Response.json({ user: { id: 'cached1', username: 'un', global_name: 'Global' }, nick: 'Nick' })
    }) as any
    expect(await getMemberDisplayName('t', 'gname', 'cached1')).toBe('Nick')
    expect(await getMemberDisplayName('t', 'gname', 'cached1')).toBe('Nick')
    expect(calls).toBe(1)
  })

  it('does not cache a failed lookup', async () => {
    let calls = 0
    globalThis.fetch = vi.fn(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input.url
      if (!String(url).includes('discord.com')) return realFetch(input, init)
      calls++
      return new Response('nope', { status: 404 })
    }) as any
    expect(await getMemberDisplayName('t', 'gname', 'ghost1')).toBeNull()
    expect(await getMemberDisplayName('t', 'gname', 'ghost1')).toBeNull()
    expect(calls).toBe(4) // member + global lookup, twice
  })

  it('skips the global lookup when Discord rate-limits the member lookup', async () => {
    const urls: string[] = []
    globalThis.fetch = vi.fn(async (input: any, init?: any) => {
      const url = String(typeof input === 'string' ? input : input.url)
      if (!url.includes('discord.com')) return realFetch(input, init)
      urls.push(url)
      return new Response('slow down', { status: 429 })
    }) as any
    expect(await getMemberDisplayName('t', 'gname', 'limited1')).toBeNull()
    expect(urls).toHaveLength(1)
    expect(urls[0]).toContain('/members/limited1')
  })
})
