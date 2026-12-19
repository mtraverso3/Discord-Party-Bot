// Dashboard routes for the server itself and the signed-in admin: settings,
// channels, dashboard admins, the audit log and party history.

import type { AppBindings } from '../../types'
import type { AdminIdentity } from '../api'
import { MAX_ENABLED_GAMES } from '../../lib/games'
import { enabledGames, getGuildSettings, sanitizeSettings, saveGuildSettings } from '../../store/settings'
import { getAudit } from '../../store/audit'
import { addAdmin, getAdminDisplayName, listAdmins, removeAdmin } from '../../store/adminAuth'
import * as history from '../../store/history'
import * as games from '../../store/games'
import { getBotGuilds, getGuildChannels, getUserById } from '../../lib/discord'
import { getAugmentTextJson } from '../../lib/augment-text'
import { del, get, json, patch, post, type Route } from '../router'

/** Routes that need no ?guild=. */
export const guildlessRoutes: Route[] = [
  get('/me', c => meRoute(c.env, c.identity, c.email)),
  get('/guilds', c => listGuilds(c.env, c.identity)),
  get('/lol/augment-text', c => augmentTextRoute(c.env)),
]

export const serverRoutes: Route[] = [
  get('/settings', async c => json(await getGuildSettings(c.env.DB, c.guildId))),
  patch('/settings', c => patchSettings(c.env, c.guildId, c.body)),
  get('/channels', c => listChannels(c.env, c.guildId, c.url.searchParams.get('kind'))),
  get('/admins', async c => json(await listAdmins(c.env.DB, c.guildId))),
  post('/admins', c => addAdminRoute(c.env, c.guildId, c.body, c.email)),
  del('/admins/:user', c => removeAdminRoute(c.env, c.guildId, c.params.user!)),
  get('/log', async c => {
    const limit = c.url.searchParams.get('limit')
    const before = c.url.searchParams.get('before')
    return json(await getAudit(c.env.DB, c.guildId, {
      limit: limit ? Number(limit) : undefined,
      before: before ? Number(before) : undefined,
    }))
  }),
  get('/history', c => listHistory(c.env, c.guildId, c.url.searchParams)),
  get('/history/:id', c => getHistoryDetail(c.env, c.guildId, c.params.id!)),
]

async function patchSettings(env: AppBindings, guildId: string, body: any): Promise<Response> {
  const current = await getGuildSettings(env.DB, guildId)

  if (body.maxParties != null) {
    const n = Number(body.maxParties)
    if (!Number.isInteger(n) || n < 1 || n > 50) return json({ error: 'maxParties must be 1–50' }, 400)
  }
  if (body.defaultCap != null) {
    const n = Number(body.defaultCap)
    if (!Number.isInteger(n) || n < 2 || n > 50) return json({ error: 'defaultCap must be 2–50' }, 400)
  }
  if (body.customGames != null && !Array.isArray(body.customGames)) {
    return json({ error: 'customGames must be an array of game names' }, 400)
  }
  if (body.disabledGames != null && !Array.isArray(body.disabledGames)) {
    return json({ error: 'disabledGames must be an array of game names' }, 400)
  }

  const settings = sanitizeSettings({ ...current, ...body })
  // The create/edit modal's game picker is a Discord select: it needs at least
  // one option and takes at most 25.
  const enabled = enabledGames(settings).length
  if (enabled === 0) return json({ error: 'Keep at least one game enabled' }, 400)
  if (enabled > MAX_ENABLED_GAMES) {
    return json({ error: `At most ${MAX_ENABLED_GAMES} games can be enabled at once (Discord's limit). Switch some off first.` }, 400)
  }
  await saveGuildSettings(env.DB, guildId, settings)
  return json(settings)
}

async function listHistory(env: AppBindings, guildId: string, params: URLSearchParams): Promise<Response> {
  const limit = Math.min(Math.max(Number(params.get('limit')) || 100, 1), 200)
  const offset = Math.max(Number(params.get('offset')) || 0, 0)
  return json(await history.listSessions(env.DB, guildId, limit, offset))
}

async function getHistoryDetail(env: AppBindings, guildId: string, idRaw: string): Promise<Response> {
  const historyId = Number(idRaw)
  if (!Number.isInteger(historyId)) return json({ error: 'Invalid history id' }, 400)
  const session = await history.getSession(env.DB, guildId, historyId)
  if (!session) return json({ error: 'History not found' }, 404)
  const [events, gameList] = await Promise.all([
    history.getSessionEvents(env.DB, historyId),
    games.listGamesForHistory(env.DB, historyId),
  ])
  return json({ session, events, games: gameList })
}

/**
 * Identify the current admin for the UI header. Super admins get their real
 * Cloudflare Access email. Magic-link admins are pinned to a synthetic
 * `<userId>@<guildId>.discord.local` email that should never be shown to them —
 * we resolve their Discord display name instead (from the allow-list, falling
 * back to the live global name, then the bare ID) and withhold the email.
 */
async function meRoute(env: AppBindings, identity: AdminIdentity, email?: string): Promise<Response> {
  if (identity.superAdmin) return json({ email, superAdmin: true })

  const { guildId, userId } = identity
  let displayName = userId ? await getAdminDisplayName(env.DB, guildId!, userId).catch(() => null) : null
  if (!displayName && userId) {
    const user = await getUserById(env.DISCORD_BOT_TOKEN, userId).catch(() => null)
    displayName = user ? (user.global_name ?? user.username) : userId
  }
  return json({ superAdmin: false, guildId, displayName: displayName ?? userId })
}

async function listGuilds(env: AppBindings, identity: AdminIdentity): Promise<Response> {
  const guilds = await getBotGuilds(env.DISCORD_BOT_TOKEN).catch(() => [])
  // Magic-link admins only ever see the one guild they're scoped to.
  const scoped = identity.superAdmin ? guilds : guilds.filter(g => g.id === identity.guildId)
  return json(scoped.map(g => ({ id: g.id, name: g.name, icon: g.icon })))
}

async function addAdminRoute(env: AppBindings, guildId: string, body: any, email?: string): Promise<Response> {
  const userId = (body.userId ?? '').toString().trim()
  if (!/^\d{15,21}$/.test(userId)) return json({ error: 'A valid Discord user ID is required' }, 400)

  // Prefer a caller-supplied name (from the member picker); otherwise resolve
  // the global Discord username so the list shows something readable.
  let displayName = (body.displayName ?? '').toString().trim().slice(0, 100)
  if (!displayName) {
    const user = await getUserById(env.DISCORD_BOT_TOKEN, userId).catch(() => null)
    displayName = user ? (user.global_name ?? user.username) : userId
  }

  await addAdmin(env.DB, { guildId, userId, displayName, addedBy: email ?? null })
  return json(await listAdmins(env.DB, guildId))
}

async function removeAdminRoute(env: AppBindings, guildId: string, userId: string): Promise<Response> {
  const ok = await removeAdmin(env.DB, guildId, userId)
  return ok ? json({ status: 'removed' }) : json({ error: 'Not on the admin list' }, 404)
}

async function listChannels(env: AppBindings, guildId: string, kind: string | null): Promise<Response> {
  const type = kind === 'text' ? 0 : 2  // default voice, for back-compat
  const channels = await getGuildChannels(env.DISCORD_BOT_TOKEN, guildId).catch(() => [])
  return json(channels.filter(c => c.type === type).map(c => ({ id: c.id, name: c.name })))
}

/** Augment hover text built by the cron; `{}` until the first refresh lands. */
async function augmentTextRoute(env: AppBindings): Promise<Response> {
  const stored = await getAugmentTextJson(env.DB)
  return new Response(stored?.json ?? '{}', {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, max-age=3600' },
  })
}
