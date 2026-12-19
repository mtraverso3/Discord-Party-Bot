import type { GuildSettings } from '../types'
import { guildGames, sanitizeCustomGames } from '../lib/games'

export { enabledGames, gameAllowed, guildGames, isKnownGame } from '../lib/games'

export const SETTINGS_DEFAULTS: GuildSettings = {
  maxParties: 10,
  defaultCap: 10,
  customGames: [],     // added on top of the built-in catalog
  disabledGames: [],   // empty = every known game enabled
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = Number(v)
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback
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
  }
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
    .first<{ max_parties: number; default_cap: number; custom_games: string; disabled_games: string }>()
  if (!row) return { ...SETTINGS_DEFAULTS }
  return sanitizeSettings({
    maxParties: row.max_parties,
    defaultCap: row.default_cap,
    customGames: parseList(row.custom_games),
    disabledGames: parseList(row.disabled_games),
  })
}

export async function saveGuildSettings(db: D1Database, guildId: string, settings: GuildSettings): Promise<void> {
  await db.prepare(`
    INSERT INTO guild_settings (guild_id, max_parties, default_cap, custom_games, disabled_games)
    VALUES (?1, ?2, ?3, ?4, ?5)
    ON CONFLICT (guild_id) DO UPDATE SET
      max_parties = ?2, default_cap = ?3, custom_games = ?4, disabled_games = ?5
  `).bind(
    guildId, settings.maxParties, settings.defaultCap,
    JSON.stringify(settings.customGames),
    JSON.stringify(settings.disabledGames),
  ).run()
}
