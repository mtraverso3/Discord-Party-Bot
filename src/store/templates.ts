import type { PartyTemplate, TemplateHostMode } from '../types'
import { getGuildSettings, guildGames } from './settings'
import { randomId } from '../lib/id'

const MAX_TEMPLATES = 50

interface TemplateRow {
  id: string
  label: string
  name: string
  description: string
  game: string
  max_size: number
  voice_channel_id: string | null
  banlist: string | null
  rules_required: number
  host_mode: string
  is_default: number
  channel_id: string | null
  created_at: number
  updated_at: number
}

function toTemplate(r: TemplateRow): PartyTemplate {
  return {
    id: r.id,
    label: r.label,
    name: r.name,
    description: r.description,
    game: r.game,
    maxSize: r.max_size,
    voiceChannelId: r.voice_channel_id ?? undefined,
    banlist: r.banlist ?? undefined,
    rulesRequired: !!r.rules_required,
    hostMode: hostMode(r.host_mode),
    isDefault: !!r.is_default,
    channelId: r.channel_id ?? undefined,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export const HOST_MODES: readonly TemplateHostMode[] = ['runner', 'unclaimed']

function hostMode(v: unknown): TemplateHostMode {
  return HOST_MODES.includes(v as TemplateHostMode) ? v as TemplateHostMode : 'runner'
}

export async function getTemplates(db: D1Database, guildId: string): Promise<PartyTemplate[]> {
  const { results } = await db.prepare('SELECT * FROM templates WHERE guild_id = ?1 ORDER BY created_at')
    .bind(guildId).all<TemplateRow>()
  return results.map(toTemplate)
}

export async function getTemplate(db: D1Database, guildId: string, id: string): Promise<PartyTemplate | null> {
  const row = await db.prepare('SELECT * FROM templates WHERE guild_id = ?1 AND id = ?2')
    .bind(guildId, id).first<TemplateRow>()
  return row ? toTemplate(row) : null
}

/**
 * Coerce admin-submitted fields into the stored template shape. `games` is the
 * guild's game list; anything else falls back to "Other".
 */
export function sanitizeTemplateInput(raw: any, games: readonly string[]): {
  label: string
  name: string
  description: string
  game: string
  maxSize: number
  voiceChannelId?: string
  banlist?: string
  rulesRequired: boolean
  hostMode: TemplateHostMode
  isDefault: boolean
  channelId?: string
} {
  const game = (raw?.game ?? 'Other').toString()
  const maxSize = Number(raw?.maxSize)
  const banlist = (raw?.banlist ?? '').toString().trim()
  return {
    label: (raw?.label ?? '').toString().trim().slice(0, 100),
    name: (raw?.name ?? '').toString().trim().slice(0, 100),
    description: (raw?.description ?? '').toString().slice(0, 1000),
    game: games.includes(game) ? game : 'Other',
    maxSize: Number.isInteger(maxSize) && maxSize >= 2 && maxSize <= 50 ? maxSize : 10,
    voiceChannelId: (raw?.voiceChannelId ?? '').toString() || undefined,
    banlist: banlist || undefined,
    rulesRequired: !!raw?.rulesRequired,
    hostMode: hostMode(raw?.hostMode),
    isDefault: !!raw?.isDefault,
    channelId: (raw?.channelId ?? '').toString() || undefined,
  }
}

/** Clearing the old default and setting the new one go in one batch. */
function clearDefault(db: D1Database, guildId: string, exceptId: string): D1PreparedStatement {
  return db.prepare('UPDATE templates SET is_default = 0 WHERE guild_id = ?1 AND id != ?2 AND is_default = 1')
    .bind(guildId, exceptId)
}

export async function createTemplate(
  db: D1Database, guildId: string, raw: any,
): Promise<{ ok: true; template: PartyTemplate } | { ok: false; error: string }> {
  const count = await db.prepare('SELECT COUNT(*) AS n FROM templates WHERE guild_id = ?1')
    .bind(guildId).first<{ n: number }>()
  if ((count?.n ?? 0) >= MAX_TEMPLATES) return { ok: false, error: `Guild already has ${MAX_TEMPLATES} templates` }

  const input = sanitizeTemplateInput(raw, guildGames(await getGuildSettings(db, guildId)))
  if (!input.label) return { ok: false, error: 'A template label is required' }

  const now = Date.now()
  const id = randomId()
  const insert = db.prepare(`
    INSERT INTO templates (guild_id, id, label, name, description, game, max_size, voice_channel_id,
                           banlist, rules_required, host_mode, is_default, channel_id, created_at, updated_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?11, ?12, ?13, ?14, ?10, ?10)
  `).bind(guildId, id, input.label, input.name, input.description, input.game,
    input.maxSize, input.voiceChannelId ?? null, input.banlist ?? null, now,
    input.rulesRequired ? 1 : 0, input.hostMode, input.isDefault ? 1 : 0, input.channelId ?? null)
  await db.batch(input.isDefault ? [clearDefault(db, guildId, id), insert] : [insert])

  const template = await getTemplate(db, guildId, id)
  return template ? { ok: true, template } : { ok: false, error: 'Template vanished after create' }
}

export async function updateTemplate(
  db: D1Database, guildId: string, id: string, raw: any,
): Promise<{ ok: true; template: PartyTemplate } | { ok: false; error: string }> {
  const existing = await getTemplate(db, guildId, id)
  if (!existing) return { ok: false, error: 'Template not found' }

  const input = sanitizeTemplateInput(raw, guildGames(await getGuildSettings(db, guildId)))
  if (!input.label) return { ok: false, error: 'A template label is required' }

  const update = db.prepare(`
    UPDATE templates SET label = ?3, name = ?4, description = ?5, game = ?6, max_size = ?7,
      voice_channel_id = ?8, banlist = ?9, rules_required = ?11, host_mode = ?12, is_default = ?13,
      channel_id = ?14, updated_at = ?10
    WHERE guild_id = ?1 AND id = ?2
  `).bind(guildId, id, input.label, input.name, input.description, input.game,
    input.maxSize, input.voiceChannelId ?? null, input.banlist ?? null, Date.now(),
    input.rulesRequired ? 1 : 0, input.hostMode, input.isDefault ? 1 : 0, input.channelId ?? null)
  await db.batch(input.isDefault ? [clearDefault(db, guildId, id), update] : [update])

  const template = await getTemplate(db, guildId, id)
  return template ? { ok: true, template } : { ok: false, error: 'Template not found' }
}

export async function deleteTemplate(db: D1Database, guildId: string, id: string): Promise<boolean> {
  const res = await db.prepare('DELETE FROM templates WHERE guild_id = ?1 AND id = ?2').bind(guildId, id).run()
  return res.meta.changes > 0
}

/**
 * The template `/party host` uses when none is named: the one marked default,
 * else the only template the guild has. null when there are none or several.
 */
export function pickHostTemplate(templates: PartyTemplate[]): PartyTemplate | null {
  return templates.find(t => t.isDefault) ?? (templates.length === 1 ? templates[0]! : null)
}

/** A template by ID, or failing that by label (case-insensitive). */
export function findTemplate(templates: PartyTemplate[], query: string): PartyTemplate | null {
  const q = query.trim().toLowerCase()
  if (!q) return null
  return templates.find(t => t.id.toLowerCase() === q)
    ?? templates.find(t => t.label.toLowerCase() === q)
    ?? null
}
