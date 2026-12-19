import type { ClaimPolicy, GuildSettings, HostPolicy } from '../types'
import { guildGames, sanitizeCustomGames } from '../lib/games'

export { enabledGames, gameAllowed, guildGames, isKnownGame } from '../lib/games'

export const SETTINGS_DEFAULTS: GuildSettings = {
  maxParties: 10,
  defaultCap: 10,
  customGames: [],     // added on top of the built-in catalog
  disabledGames: [],   // empty = every known game enabled
  clientInviters: [],  // party owners can always invite; these users can too
  partyBumpers: [],    // party owners can always bump; these users can too
  claimPolicy: 'anyone',
  hostPolicy: 'hosts',
}

export const CLAIM_POLICIES: readonly ClaimPolicy[] = ['anyone', 'members', 'hosts']

function claimPolicy(v: unknown): ClaimPolicy {
  return CLAIM_POLICIES.includes(v as ClaimPolicy) ? v as ClaimPolicy : SETTINGS_DEFAULTS.claimPolicy
}

export const HOST_POLICIES: readonly HostPolicy[] = ['hosts', 'anyone']

function hostPolicy(v: unknown): HostPolicy {
  return HOST_POLICIES.includes(v as HostPolicy) ? v as HostPolicy : SETTINGS_DEFAULTS.hostPolicy
}

const DISCORD_ID_RE = /^\d{5,25}$/
const MAX_CLIENT_INVITERS = 50
const MAX_PARTY_BUMPERS = 50

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = Number(v)
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback
}

function idList(v: unknown, max: number): string[] {
  return Array.isArray(v)
    ? [...new Set<string>(v.filter(
        (id: unknown): id is string => typeof id === 'string' && DISCORD_ID_RE.test(id),
      ))].slice(0, max)
    : []
}

/** Coerce arbitrary stored/submitted data into a valid settings object. */
export function sanitizeSettings(raw: any): GuildSettings {
  const customGames = sanitizeCustomGames(raw?.customGames)
  const known = new Set(guildGames({ customGames, disabledGames: [] }))
  return {
    maxParties: clampInt(raw?.maxParties, 1, 50, SETTINGS_DEFAULTS.maxParties),
    defaultCap: clampInt(raw?.defaultCap, 2, 50, SETTINGS_DEFAULTS.defaultCap),
    customGames,
    disabledGames: Array.isArray(raw?.disabledGames)
      ? [...new Set<string>(raw.disabledGames.filter((g: unknown): g is string => typeof g === 'string' && known.has(g)))]
      : [],
    clientInviters: idList(raw?.clientInviters, MAX_CLIENT_INVITERS),
    partyBumpers: idList(raw?.partyBumpers, MAX_PARTY_BUMPERS),
    claimPolicy: claimPolicy(raw?.claimPolicy),
    hostPolicy: hostPolicy(raw?.hostPolicy),
  }
}

/**
 * Whether a user may bump the given party: the owner, or a designated bumper.
 * An unclaimed party has nobody to bump it, so any member may (the callers
 * only ask about a party the user is in).
 */
export function canBump(settings: GuildSettings, party: { ownerId: string }, userId: string): boolean {
  return party.ownerId === userId || party.ownerId === '' || settings.partyBumpers.includes(userId)
}

/**
 * Whether the server's claim policy lets this user claim an unclaimed party.
 * `isHost` is a dashboard admin or a member with Manage Server.
 */
export function canClaim(
  settings: GuildSettings, party: { members: { userId: string }[]; queue: { userId: string }[] },
  userId: string, isHost: boolean,
): boolean {
  if (isHost || settings.claimPolicy === 'anyone') return true
  if (settings.claimPolicy === 'members') {
    return party.members.some(m => m.userId === userId) || party.queue.some(q => q.userId === userId)
  }
  return false
}

function parseList(json: string): string[] {
  try {
    const v = JSON.parse(json)
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

export async function getGuildSettings(db: D1Database, guildId: string): Promise<GuildSettings> {
  const row = await db.prepare('SELECT * FROM guild_settings WHERE guild_id = ?1').bind(guildId)
    .first<{ max_parties: number; default_cap: number; custom_games: string; disabled_games: string; client_inviters: string; party_bumpers: string; claim_policy: string; host_policy: string }>()
  if (!row) return { ...SETTINGS_DEFAULTS }
  return sanitizeSettings({
    maxParties: row.max_parties,
    defaultCap: row.default_cap,
    customGames: parseList(row.custom_games),
    disabledGames: parseList(row.disabled_games),
    clientInviters: parseList(row.client_inviters),
    partyBumpers: parseList(row.party_bumpers),
    claimPolicy: row.claim_policy,
    hostPolicy: row.host_policy,
  })
}

export async function saveGuildSettings(db: D1Database, guildId: string, settings: GuildSettings): Promise<void> {
  await db.prepare(`
    INSERT INTO guild_settings (guild_id, max_parties, default_cap, custom_games, disabled_games, client_inviters, party_bumpers, claim_policy, host_policy)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
    ON CONFLICT (guild_id) DO UPDATE SET
      max_parties = ?2, default_cap = ?3, custom_games = ?4, disabled_games = ?5, client_inviters = ?6, party_bumpers = ?7,
      claim_policy = ?8, host_policy = ?9
  `).bind(
    guildId, settings.maxParties, settings.defaultCap,
    JSON.stringify(settings.customGames),
    JSON.stringify(settings.disabledGames),
    JSON.stringify(settings.clientInviters),
    JSON.stringify(settings.partyBumpers),
    settings.claimPolicy,
    settings.hostPolicy,
  ).run()
}
