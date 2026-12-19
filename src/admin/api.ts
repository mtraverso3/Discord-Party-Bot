import { rulesAccess, rulesErrorMessage } from '../lib/rules'
import type { AppBindings } from '../types'
import { repostPartyEmbed, tryMarkDisbanded, trySyncEmbed } from '../lib/party'
import * as parties from '../store/parties'
import { IGN_MAX, getIgnMap, getUserIgn, getUserProfile, saveUserIgn } from '../store/profiles'
import { MAX_ENABLED_GAMES } from '../lib/games'
import { enabledGames, getGuildSettings, isKnownGame, sanitizeSettings, saveGuildSettings } from '../store/settings'
import {
  CLAIM_POLICIES, HOST_POLICIES, applyLegacyAccessSettings, getGuildPermissions, legacyAccessSettings,
} from '../store/permissions'
import { createTemplate, deleteTemplate, getTemplate, getTemplates, updateTemplate } from '../store/templates'
import { getAudit } from '../store/audit'
import { recordAudit } from '../lib/audit'
import { describeAdminAction, snapshotForAudit } from './audit'
import { addAdmin, getAdminDisplayName, isAdmin, listAdmins, removeAdmin } from '../store/adminAuth'
import * as history from '../store/history'
import * as games from '../store/games'
import * as notes from '../store/notes'
import { getBotGuilds, getGuildChannels, getGuildMember, getMemberAvatarUrl, getMemberDisplayName, getUserById, getUserVoiceChannel, searchGuildMembers } from '../lib/discord'
import { handleRulesAdmin } from './rules'
import { checkGuildChannels } from './channels'
import { spawnParty } from '../lib/spawn'
import { clientIp, rateLimited } from '../lib/rate-limit'
import { maintenanceResponse } from '../lib/maintenance'
import { getAugmentTextJson } from '../lib/augment-text'
import { log, routeOf } from '../lib/telemetry'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

export interface AdminIdentity {
  /** True for Cloudflare Access email logins — full, cross-guild access. */
  superAdmin: boolean
  /** For magic-link admins, the one guild they're scoped to. */
  guildId?: string
  /** For magic-link admins, their Discord user ID (from the synthetic email). */
  userId?: string
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Classify the Access-authenticated identity. Magic-link admins arrive with the
 * synthetic email the Worker's OIDC provider minted — `<userId>@<guildId>.<domain>`
 * — which pins them to that one guild. Any other email (or none) is a super
 * admin (real Cloudflare Access SSO) with unrestricted, cross-guild access.
 */
export function adminIdentity(env: AppBindings, email?: string): AdminIdentity {
  const domain = env.OIDC_EMAIL_DOMAIN || 'discord.local'
  const m = email?.match(new RegExp(`^(\\d+)@([^@.]+)\\.${escapeRegex(domain)}$`))
  return m ? { superAdmin: false, userId: m[1], guildId: m[2] } : { superAdmin: true }
}

/**
 * Whether a real (non-synthetic) Access email may act as a super admin. With
 * SUPER_ADMIN_EMAILS set, only the listed addresses may; unset keeps the
 * original behaviour of trusting whoever the Access policy lets through.
 */
function superAdminAllowed(env: AppBindings, email?: string): boolean {
  const list = env.SUPER_ADMIN_EMAILS
  if (!list?.trim()) return true
  if (!email) return false
  const allowed = list.split(',').map(e => e.trim().toLowerCase()).filter(Boolean)
  return allowed.includes(email.toLowerCase())
}

// Routes that make one Discord API call per user they're asked about.
const FANOUT_ROUTE = /^\/admin\/api\/(members(\/resolve|\/avatars)?|parties\/[^/]+\/voice)$/

/**
 * A page on another site must not be able to drive the API with the admin's
 * Access cookie. Browsers label every request with where it came from.
 */
function isCrossSite(req: Request, url: URL): boolean {
  const site = req.headers.get('sec-fetch-site')
  if (site && site !== 'same-origin' && site !== 'none') return true
  const origin = req.headers.get('origin')
  return !!origin && origin !== url.origin
}

export async function handleAdminApi(req: Request, env: AppBindings, url: URL, email?: string): Promise<Response> {
  const res = await handleAdminApiInner(req, env, url, email)
  // Refused changes never reach the audit log (nothing happened), but they are
  // worth seeing: a scoped admin poking at another guild, a stale form, a
  // Discord call that failed. 500s are already logged as errors below.
  if (req.method !== 'GET' && req.method !== 'HEAD' && res.status >= 400 && res.status !== 500) {
    const reason = await res.clone().json<{ error?: string }>().then(b => b?.error, () => undefined)
    log.warn('admin action rejected', {
      guildId: url.searchParams.get('guild') ?? undefined,
      method: req.method,
      route: routeOf(url.pathname.slice('/admin/api'.length)),
      status: res.status,
      actorId: adminIdentity(env, email).userId,
      reason,
    })
  }
  return res
}

async function handleAdminApiInner(req: Request, env: AppBindings, url: URL, email?: string): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD' && isCrossSite(req, url)) {
    return json({ error: 'Cross-origin changes are not allowed.' }, 403)
  }
  const updating = await maintenanceResponse(env.DB)
  if (updating) return updating

  const who = email ?? clientIp(req)
  const limited = await rateLimited(env.ADMIN_LIMITER, who, `admin ${url.pathname}`)
    ?? (FANOUT_ROUTE.test(url.pathname) ? await rateLimited(env.ADMIN_FANOUT_LIMITER, who, `admin ${url.pathname}`) : null)
  if (limited) return limited

  const guildId = url.searchParams.get('guild')
  const identity = adminIdentity(env, email)

  const path = url.pathname.slice('/admin/api'.length)
  const method = req.method

  // Cross-guild endpoints don't need a ?guild= param. Everything else (including
  // the now per-guild admin allow-list) is scoped to a specific guild.
  const guildless = path === '/me' || path === '/guilds' || path === '/lol/augment-text'
  if (!guildId && !guildless) {
    return json({ error: 'guild query param required' }, 400)
  }

  if (identity.superAdmin && !superAdminAllowed(env, email)) {
    return json({ error: 'Forbidden — not on the super admin list' }, 403)
  }

  // Magic-link admins are pinned to the single guild that minted their link.
  // Super admins (real CF Access email) are unrestricted — the status quo.
  if (!identity.superAdmin) {
    if (guildId && guildId !== identity.guildId) {
      return json({ error: 'Forbidden — outside your guild' }, 403)
    }
    // The allow-list is also checked at login, but Cloudflare Access keeps
    // its own session for hours after that. Check on every call so removing
    // someone takes effect at once rather than when that session ends.
    if (!(await isAdmin(env.DB, identity.guildId!, identity.userId!))) {
      return json({ error: 'Forbidden — no longer on this server’s admin allow-list' }, 403)
    }
    // Managing the allow-list (adding/removing admins) is reserved to super admins.
    const isAdminMutation = path === '/admins' && method === 'POST'
      || /^\/admins\/[^/]+$/.test(path) && method === 'DELETE'
    if (isAdminMutation) {
      return json({ error: 'Only super admins can manage the admin allow-list' }, 403)
    }
  }

  const body = !path.startsWith('/rules/') && (method === 'POST' || method === 'PATCH') && req.headers.get('content-type')?.includes('json')
    ? await req.json<any>().catch(() => ({}))
    : {}

  const route = async (): Promise<Response> => {
    if (path.startsWith('/rules/')) return handleRulesAdmin(req, env, guildId!, path, email || identity.userId || 'Admin panel')
    if (path === '/me' && method === 'GET') return await meRoute(env, identity, email)
    if (path === '/guilds' && method === 'GET') return await listGuilds(env, identity)
    if (path === '/lol/augment-text' && method === 'GET') return await augmentTextRoute(env)
    if (path === '/admins' && method === 'GET') return json(await listAdmins(env.DB, guildId!))
    if (path === '/admins' && method === 'POST') return await addAdminRoute(env, guildId!, body, email)
    const adm = path.match(/^\/admins\/([^/]+)$/)
    if (adm && method === 'DELETE') return await removeAdminRoute(env, guildId!, adm[1]!)
    if (path === '/log' && method === 'GET') {
      const limit = url.searchParams.get('limit')
      const before = url.searchParams.get('before')
      return json(await getAudit(env.DB, guildId!, {
        limit: limit ? Number(limit) : undefined,
        before: before ? Number(before) : undefined,
      }))
    }
    if (path === '/history' && method === 'GET') return await listHistory(env, guildId!, url.searchParams)
    const hm = path.match(/^\/history\/([^/]+)$/)
    if (hm && method === 'GET') return await getHistoryDetail(env, guildId!, hm[1]!)
    if (path === '/parties' && method === 'GET') return json(await parties.listParties(env.DB, guildId!))
    if (path === '/parties' && method === 'POST') return await createOne(env, guildId!, body, identity.userId)
    if (path === '/channels' && method === 'GET') return await listChannels(env, guildId!, url.searchParams.get('kind'))
    if (path === '/members/resolve' && method === 'GET') return await resolveMembers(env, guildId!, url.searchParams.get('ids'))
    if (path === '/members/avatars' && method === 'GET') return await memberAvatars(env, guildId!, url.searchParams.get('ids'))
    if (path === '/members' && method === 'GET') return await searchMembers(env, guildId!, url.searchParams.get('q'))
    if (path === '/clear' && method === 'POST') return await clearAllParties(env, guildId!)
    if (path === '/settings' && method === 'GET') return json(await settingsView(env, guildId!))
    if (path === '/settings' && method === 'PATCH') return await patchSettings(env, guildId!, body, email || identity.userId || null)
    if (path === '/templates' && method === 'GET') return json(await getTemplates(env.DB, guildId!))
    if (path === '/templates' && method === 'POST') return await createTemplateRoute(env, guildId!, body)

    const tm = path.match(/^\/templates\/([^/]+)(\/.*)?$/)
    if (tm) {
      const templateId = tm[1]!
      const sub = tm[2] ?? ''
      if (sub === '' && method === 'PATCH')  return await updateTemplateRoute(env, guildId!, templateId, body)
      if (sub === '' && method === 'DELETE') return await deleteTemplateRoute(env, guildId!, templateId)
      if (sub === '/apply' && method === 'POST') return await applyTemplate(env, guildId!, templateId, body, identity.userId)
    }

    const m = path.match(/^\/parties\/([^/]+)(\/.*)?$/)
    if (m) {
      const partyId = m[1]!
      const sub = m[2] ?? ''
      const G = guildId!

      if (sub === '' && method === 'GET')    return await getOne(env, G, partyId)
      if (sub === '' && method === 'PATCH')  return await patchOne(env, G, partyId, body)
      if (sub === '' && method === 'DELETE') return await disbandOne(env, G, partyId)
      if (sub === '/close' && method === 'POST') return await closeOne(env, G, partyId)
      if (sub === '/open'  && method === 'POST') return await openOne(env, G, partyId)
      if (sub === '/bump'  && method === 'POST') return await bumpOne(env, G, partyId, body)
      if (sub === '/voice' && method === 'GET')  return await voiceStatus(env, G, partyId)
      if (sub === '/games' && method === 'GET')  return await partyGames(env, G, partyId)
      if (sub === '/banlist' && method === 'PATCH') return await setBanlistRoute(env, G, partyId, body)
      if (sub === '/members' && method === 'POST') return await addMember(env, G, partyId, body)

      const mm = sub.match(/^\/members\/([^/]+)(\/.*)?$/)
      if (mm) {
        const userId = mm[1]!
        const op = mm[2] ?? ''
        if (op === '' && method === 'DELETE') return await removeMemberRoute(env, G, partyId, userId)
        if (op === '/approve' && method === 'POST') return await approveQueuedRoute(env, G, partyId, userId)
        if (op === '/promote' && method === 'POST') return await promoteMemberRoute(env, G, partyId, userId)
      }

      const qmv = sub.match(/^\/queue\/([^/]+)\/move$/)
      if (qmv && method === 'POST') return await moveQueuedRoute(env, G, partyId, qmv[1]!, body)

      const qm = sub.match(/^\/queue\/([^/]+)$/)
      if (qm && method === 'DELETE') return await denyQueuedRoute(env, G, partyId, qm[1]!)
    }

    const um = path.match(/^\/users\/([^/]+)(\/.*)?$/)
    if (um) {
      const userId = um[1]!
      const op = um[2] ?? ''
      if (op === '' && method === 'GET') return await getUser(env, guildId!, userId, identity.superAdmin)
      if (op === '/profile' && method === 'PATCH') return await patchUserProfile(env, guildId!, userId, body)
      if (op === '/history' && method === 'GET') return json(await history.listSessionsForUser(env.DB, guildId!, userId))
      if (op === '/games' && method === 'GET') return json(await games.listGamesForUser(env.DB, guildId!, userId))
      if (op === '/notes' && method === 'GET') return json(await notes.listNotes(env.DB, guildId!, userId))
      if (op === '/notes' && method === 'POST') return await addNoteRoute(env, guildId!, userId, body, email)

      const nm = op.match(/^\/notes\/(\d+)$/)
      if (nm) {
        const noteId = Number(nm[1]!)
        if (method === 'PATCH')  return await updateNoteRoute(env, guildId!, noteId, body)
        if (method === 'DELETE') return await deleteNoteRoute(env, guildId!, noteId)
      }
    }

    return json({ error: 'Not found' }, 404)
  }

  // Central audit trail: every successful mutation, attributed to the admin
  // and described from the state just before and the response just after.
  const audited = !!guildId && method !== 'GET' && method !== 'HEAD'
  const before = audited ? await snapshotForAudit(env, guildId!, method, path) : {}
  // The rules routes read their own body, so keep a copy for the description.
  const auditBody = audited && path.startsWith('/rules/')
    ? await req.clone().json<any>().catch(() => ({}))
    : body

  try {
    const res = await route()
    if (audited && res.status < 400) {
      const result = await res.clone().json<any>().catch(() => undefined)
      const described = await describeAdminAction({ env, guildId: guildId!, method, path, body: auditBody, before, result })
      const actorName = identity.userId
        ? (await getAdminDisplayName(env.DB, guildId!, identity.userId).catch(() => null)) || undefined
        : undefined
      await recordAudit(env.DB, guildId!, {
        ts: Date.now(), email, method, path, source: 'dashboard',
        actorId: identity.userId, actorName, ...described,
      })
    }
    return res
  } catch (e) {
    if (rulesErrorMessage(e)) return json({ error: rulesErrorMessage(e) }, 403)
    log.error('admin api error', { guildId, method, route: routeOf(path), error: e })
    return json({ error: 'Internal error' }, 500)
  }
}

// ── Handlers ────────────────────────────────────────────────────────────────

/**
 * Limits and games, plus who may bump, invite, claim and use /party host.
 * The last four now live in the permission tables (src/lib/permissions.ts);
 * the Settings page still edits them as plain fields.
 */
export async function settingsView(env: AppBindings, guildId: string) {
  const [settings, perms] = await Promise.all([getGuildSettings(env.DB, guildId), getGuildPermissions(env.DB, guildId)])
  return { ...settings, ...legacyAccessSettings(perms) }
}

const ID_LIST_MAX = 50
const idList = (v: unknown[]) =>
  [...new Set(v.filter((id): id is string => typeof id === 'string' && /^\d{5,25}$/.test(id)))].slice(0, ID_LIST_MAX)

async function patchSettings(env: AppBindings, guildId: string, body: any, actor: string | null): Promise<Response> {
  const current = await getGuildSettings(env.DB, guildId)

  if (body.maxParties != null) {
    const n = Number(body.maxParties)
    if (!Number.isInteger(n) || n < 1 || n > 50) return json({ error: 'maxParties must be 1–50' }, 400)
  }
  if (body.defaultCap != null) {
    const n = Number(body.defaultCap)
    if (!Number.isInteger(n) || n < 2 || n > 50) return json({ error: 'defaultCap must be 2–50' }, 400)
  }
  if (body.clientInviters != null && !Array.isArray(body.clientInviters)) {
    return json({ error: 'clientInviters must be an array of user IDs' }, 400)
  }
  if (body.partyBumpers != null && !Array.isArray(body.partyBumpers)) {
    return json({ error: 'partyBumpers must be an array of user IDs' }, 400)
  }
  if (body.customGames != null && !Array.isArray(body.customGames)) {
    return json({ error: 'customGames must be an array of game names' }, 400)
  }
  if (body.disabledGames != null && !Array.isArray(body.disabledGames)) {
    return json({ error: 'disabledGames must be an array of game names' }, 400)
  }
  if (body.claimPolicy != null && !CLAIM_POLICIES.includes(body.claimPolicy)) {
    return json({ error: `claimPolicy must be one of ${CLAIM_POLICIES.join(', ')}` }, 400)
  }
  if (body.hostPolicy != null && !HOST_POLICIES.includes(body.hostPolicy)) {
    return json({ error: `hostPolicy must be one of ${HOST_POLICIES.join(', ')}` }, 400)
  }

  const settings = sanitizeSettings({ ...current, ...body })
  // The create/edit modal's game picker is a Discord select: it needs at least
  // one option and takes at most 25.
  const enabled = enabledGames(settings).length
  if (enabled === 0) return json({ error: 'Keep at least one game enabled' }, 400)
  if (enabled > MAX_ENABLED_GAMES) {
    return json({ error: `At most ${MAX_ENABLED_GAMES} games can be enabled at once (Discord's limit) — switch some off first` }, 400)
  }
  await saveGuildSettings(env.DB, guildId, settings)
  await applyLegacyAccessSettings(env.DB, guildId, {
    ...(body.partyBumpers != null && { partyBumpers: idList(body.partyBumpers) }),
    ...(body.clientInviters != null && { clientInviters: idList(body.clientInviters) }),
    ...(body.claimPolicy != null && { claimPolicy: body.claimPolicy }),
    ...(body.hostPolicy != null && { hostPolicy: body.hostPolicy }),
  }, actor)
  return json(await settingsView(env, guildId))
}

// ── Party history ─────────────────────────────────────────────────────────────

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

/** Games recorded for a live party's current session (empty if none). */
async function partyGames(env: AppBindings, guildId: string, partyId: string): Promise<Response> {
  const historyId = await history.activeSessionId(env.DB, guildId, partyId)
  if (historyId == null) return json({ historyId: null, games: [] })
  return json({ historyId, games: await games.listGamesForHistory(env.DB, historyId) })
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

// ── Admin allow-list (per-guild Discord-identity login) ─────────────────────────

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

async function searchMembers(env: AppBindings, guildId: string, q: string | null): Promise<Response> {
  const query = (q ?? '').trim()
  if (query.length < 2) return json([])
  const members = await searchGuildMembers(env.DISCORD_BOT_TOKEN, guildId, query).catch(() => [])
  return json(members.map(m => ({
    id: m.user.id,
    username: m.user.username,
    displayName: m.nick ?? m.user.global_name ?? m.user.username,
  })))
}

/**
 * Resolve a batch of user IDs to display names for the settings allowlists.
 * Prefers the guild nickname/name; falls back to the global username so members
 * who have left the guild still show a name rather than a bare ID. Runs in small
 * concurrent batches to stay clear of Discord's rate limits.
 */
async function resolveMembers(env: AppBindings, guildId: string, idsParam: string | null): Promise<Response> {
  const ids = [...new Set((idsParam ?? '').split(',').map(s => s.trim()).filter(Boolean))].slice(0, 100)
  const names: Record<string, string> = {}
  const BATCH = 5
  for (let i = 0; i < ids.length; i += BATCH) {
    await Promise.all(ids.slice(i, i + BATCH).map(async id => {
      const name = await getMemberDisplayName(env.DISCORD_BOT_TOKEN, guildId, id)
      if (name) names[id] = name
    }))
  }
  return json(names)
}

/**
 * Resolve a batch of user IDs to their Discord avatar CDN URLs, so the parties
 * page can show profile pictures instead of coloured initials. A null value
 * means the member uses a default avatar (the UI falls back to initials).
 * Backed by the same 6h-cached resolver the desktop client uses, so repeated
 * detail-page loads stay cheap on Discord's API.
 */
async function memberAvatars(env: AppBindings, guildId: string, idsParam: string | null): Promise<Response> {
  const ids = [...new Set((idsParam ?? '').split(',').map(s => s.trim()).filter(Boolean))].slice(0, 100)
  const urls: Record<string, string | null> = {}
  const BATCH = 5
  for (let i = 0; i < ids.length; i += BATCH) {
    await Promise.all(ids.slice(i, i + BATCH).map(async id => {
      urls[id] = await getMemberAvatarUrl(env.DISCORD_BOT_TOKEN, guildId, id).catch(() => null)
    }))
  }
  return json(urls)
}

async function getOne(env: AppBindings, guildId: string, partyId: string): Promise<Response> {
  const party = await parties.getParty(env.DB, guildId, partyId)
  return party ? json(party) : json({ error: 'Party not found' }, 404)
}

async function patchOne(env: AppBindings, guildId: string, partyId: string, body: any): Promise<Response> {
  const party = await parties.getParty(env.DB, guildId, partyId)
  if (!party) return json({ error: 'Party not found' }, 404)
  const channel = await checkGuildChannels(env, guildId, [{ id: body.voiceChannelId, kind: 'voice' }])
  if (!channel.ok) return json({ error: channel.error }, channel.status)

  let ignMap: Record<string, string> | undefined
  if (body.game && party.game !== body.game) {
    const ids = [...party.members.map(m => m.userId), ...party.queue.map(q => q.userId)]
    ignMap = await getIgnMap(env.DB, ids, body.game)
  }

  // Admin acts as the party's current owner, so the owner-only checks pass.
  const result = await parties.updateParty(env.DB, guildId, partyId, {
    requesterId: party.ownerId,
    name: body.name,
    description: body.description,
    maxSize: body.maxSize,
    game: body.game,
    voiceChannelId: body.voiceChannelId,
    rulesRequired: body.rulesRequired,
    ignMap,
  }, rulesAccess(env))

  if (result.status === 'not_found') return json({ error: 'Party not found' }, 404)
  if (result.status === 'invalid') return json({ error: result.message }, 400)
  if (result.status === 'unauthorized') return json({ error: 'update failed' }, 500)

  await trySyncEmbed(env, result.data)
  return json(result.data)
}

/** Dashboard wrapper over the shared spawnParty: same fields, JSON out. */
async function spawnPartyRoute(env: AppBindings, guildId: string, body: any, createdBy?: string): Promise<Response> {
  const result = await spawnParty(env, guildId, {
    unclaimed: body.unclaimed === true,
    ownerId: body.ownerId,
    channelId: body.channelId,
    name: body.name,
    description: body.description,
    game: body.game,
    maxSize: body.maxSize != null ? Number(body.maxSize) : undefined,
    voiceChannelId: body.voiceChannelId,
    banlist: body.banlist,
    rulesRequired: body.rulesRequired != null ? !!body.rulesRequired : undefined,
  }, createdBy)
  return result.ok ? json(result.party) : json({ error: result.error }, result.status)
}

async function createOne(env: AppBindings, guildId: string, body: any, createdBy?: string): Promise<Response> {
  return spawnPartyRoute(env, guildId, body, createdBy)
}

/** A template's channels must be this server's, like a party's. */
async function checkTemplateChannels(env: AppBindings, guildId: string, body: any): Promise<Response | null> {
  const check = await checkGuildChannels(env, guildId, [
    { id: (body?.channelId ?? '').toString() || undefined, kind: 'text' },
    { id: (body?.voiceChannelId ?? '').toString() || undefined, kind: 'voice' },
  ])
  return check.ok ? null : json({ error: check.error }, check.status)
}

async function createTemplateRoute(env: AppBindings, guildId: string, body: any): Promise<Response> {
  const bad = await checkTemplateChannels(env, guildId, body)
  if (bad) return bad
  const result = await createTemplate(env.DB, guildId, body)
  if (!result.ok) return json({ error: result.error }, 400)
  return json(result.template)
}

async function updateTemplateRoute(env: AppBindings, guildId: string, id: string, body: any): Promise<Response> {
  const bad = await checkTemplateChannels(env, guildId, body)
  if (bad) return bad
  const result = await updateTemplate(env.DB, guildId, id, body)
  if (!result.ok) return json({ error: result.error }, result.error === 'Template not found' ? 404 : 400)
  return json(result.template)
}

async function deleteTemplateRoute(env: AppBindings, guildId: string, id: string): Promise<Response> {
  const ok = await deleteTemplate(env.DB, guildId, id)
  return ok ? json({ status: 'deleted' }) : json({ error: 'Template not found' }, 404)
}

/** Create a live party from a saved template, overriding owner/channel/voice. */
async function applyTemplate(
  env: AppBindings, guildId: string, templateId: string, body: any, createdBy?: string,
): Promise<Response> {
  const template = await getTemplate(env.DB, guildId, templateId)
  if (!template) return json({ error: 'Template not found' }, 404)

  return spawnPartyRoute(env, guildId, {
    ownerId: body.ownerId,
    unclaimed: body.unclaimed === true,
    channelId: body.channelId,
    name: template.name,
    description: template.description,
    game: template.game,
    maxSize: template.maxSize,
    // Let the apply form override the template's voice channel when given.
    voiceChannelId: (body.voiceChannelId ?? '').toString() || template.voiceChannelId,
    banlist: template.banlist,
    // The apply form may override, but the template's setting is the default.
    rulesRequired: body.rulesRequired != null ? !!body.rulesRequired : template.rulesRequired,
  }, createdBy)
}

async function bumpOne(env: AppBindings, guildId: string, partyId: string, body: any): Promise<Response> {
  const party = await parties.getParty(env.DB, guildId, partyId)
  if (!party) return json({ error: 'Party not found' }, 404)
  const requested = (body.channelId ?? '').toString().trim()
  const channelId = requested || party.embedChannelId
  if (!channelId) return json({ error: 'No channel known for this party — pass channelId' }, 400)
  const channel = await checkGuildChannels(env, guildId, [{ id: requested, kind: 'text' }])
  if (!channel.ok) return json({ error: channel.error }, channel.status)
  await repostPartyEmbed(env, party, channelId)
  return json(await parties.getParty(env.DB, guildId, partyId))
}

async function voiceStatus(env: AppBindings, guildId: string, partyId: string): Promise<Response> {
  const party = await parties.getParty(env.DB, guildId, partyId)
  if (!party) return json({ error: 'Party not found' }, 404)

  const states = await Promise.all(party.members.map(async m => ({
    userId: m.userId,
    channelId: await getUserVoiceChannel(env.DISCORD_BOT_TOKEN, guildId, m.userId).catch(() => null),
  })))

  return json({ voiceChannelId: party.voiceChannelId ?? null, states })
}

async function getUser(env: AppBindings, guildId: string, userId: string, superAdmin: boolean): Promise<Response> {
  const [globalProfile, partyId, member] = await Promise.all([
    getUserProfile(env.DB, userId),
    parties.getUserPartyId(env.DB, guildId, userId),
    getGuildMember(env.DISCORD_BOT_TOKEN, guildId, userId).catch(() => null),
  ])
  // IGNs are global. An admin scoped to one guild sees them only for people
  // this guild knows (a member now, or someone with party history here), not
  // for any Discord ID they type in.
  const knownHere = superAdmin || !!member?.user || !!partyId
    || (await history.listSessionsForUser(env.DB, guildId, userId)).length > 0
  const profile = knownHere ? globalProfile : { igns: {} }

  return json({
    userId,
    profile,
    partyId,
    // Membership is a foreign-keyed row now — a mapping can't outlive its
    // party, so partyId set always means the user really is in that party.
    partyExists: !!partyId,
    inParty: !!partyId,
    member: member?.user
      ? { username: member.user.username, displayName: member.nick ?? member.user.global_name ?? member.user.username }
      : null,
  })
}

async function patchUserProfile(env: AppBindings, guildId: string, userId: string, body: any): Promise<Response> {
  const game = (body.game ?? '').toString()
  if (!isKnownGame(await getGuildSettings(env.DB, guildId), game)) return json({ error: 'Unknown game' }, 400)
  const ign = (body.ign ?? '').toString().trim().slice(0, IGN_MAX).trim()
  // IGNs are global, so only a member of this guild can be edited from it.
  const member = await getGuildMember(env.DISCORD_BOT_TOKEN, guildId, userId).catch(() => null)
  if (!member?.user) return json({ error: 'User not in this guild' }, 404)

  await saveUserIgn(env.DB, userId, game, ign)
  const profile = await getUserProfile(env.DB, userId)

  // Mirror /party ign: if they're in a party playing that game, refresh the
  // live member IGN and embed too.
  const partyId = await parties.getUserPartyId(env.DB, guildId, userId)
  if (partyId) {
    const party = await parties.getParty(env.DB, guildId, partyId)
    if (party && party.game === game) {
      const result = await parties.setMemberIgn(env.DB, guildId, partyId, userId, ign || undefined)
      if (result.status === 'updated') await trySyncEmbed(env, result.data)
    }
  }

  return json(profile)
}

// ── User notes ────────────────────────────────────────────────────────────────

const NOTE_MAX = 2000

async function addNoteRoute(env: AppBindings, guildId: string, userId: string, body: any, email?: string): Promise<Response> {
  const text = (body.body ?? '').toString().trim().slice(0, NOTE_MAX)
  if (!text) return json({ error: 'Note body is required' }, 400)
  const note = await notes.addNote(env.DB, guildId, userId, text, email)
  return note ? json(note) : json({ error: 'Failed to save note' }, 500)
}

async function updateNoteRoute(env: AppBindings, guildId: string, noteId: number, body: any): Promise<Response> {
  const text = (body.body ?? '').toString().trim().slice(0, NOTE_MAX)
  if (!text) return json({ error: 'Note body is required' }, 400)
  const note = await notes.updateNote(env.DB, guildId, noteId, text)
  return note ? json(note) : json({ error: 'Note not found' }, 404)
}

async function deleteNoteRoute(env: AppBindings, guildId: string, noteId: number): Promise<Response> {
  const ok = await notes.deleteNote(env.DB, guildId, noteId)
  return ok ? json({ status: 'deleted' }) : json({ error: 'Note not found' }, 404)
}

async function moveQueuedRoute(env: AppBindings, guildId: string, partyId: string, userId: string, body: any): Promise<Response> {
  const direction = body.direction === 'up' ? 'up' : 'down'
  const party = await parties.getParty(env.DB, guildId, partyId)
  if (!party) return json({ error: 'Party not found' }, 404)
  const result = await parties.moveQueued(env.DB, guildId, partyId, party.ownerId, userId, direction)
  if (result.status === 'not_found') return json({ error: 'Party not found' }, 404)
  if (result.status === 'not_queued') return json({ error: 'Not in queue' }, 404)
  if (result.status === 'moved') await trySyncEmbed(env, result.data)
  return json(result.data)
}

async function disbandOne(env: AppBindings, guildId: string, partyId: string): Promise<Response> {
  const result = await parties.disbandParty(env.DB, guildId, partyId)
  if (result.status !== 'disbanded' || !result.data) {
    return json({ error: 'already gone' }, 404)
  }
  const updated = await tryMarkDisbanded(env, result.data, 'disbanded by admin')
  return json({ status: 'disbanded', embedsUpdated: updated })
}

async function clearAllParties(env: AppBindings, guildId: string): Promise<Response> {
  const cleared = await parties.disbandAllParties(env.DB, guildId)
  await Promise.all(cleared.map(party => tryMarkDisbanded(env, party, 'cleared by admin')))
  return json({ status: 'cleared', count: cleared.length })
}

async function closeOne(env: AppBindings, guildId: string, partyId: string): Promise<Response> {
  const party = await parties.getParty(env.DB, guildId, partyId)
  if (!party) return json({ error: 'Party not found' }, 404)
  const result = await parties.closeParty(env.DB, guildId, partyId, party.ownerId)
  if (result.status === 'already_closed') return json({ error: 'already closed' }, 400)
  if (result.status === 'unclaimed') return json({ error: "An unclaimed party can't be closed. Give it an owner first." }, 400)
  await trySyncEmbed(env, result.data)
  return json(result.data)
}

async function openOne(env: AppBindings, guildId: string, partyId: string): Promise<Response> {
  const party = await parties.getParty(env.DB, guildId, partyId)
  if (!party) return json({ error: 'Party not found' }, 404)
  const result = await parties.openParty(env.DB, guildId, partyId, party.ownerId, rulesAccess(env))
  if (result.status === 'already_open') return json({ error: 'already open' }, 400)
  await trySyncEmbed(env, result.data)
  return json(result.data)
}

async function setBanlistRoute(env: AppBindings, guildId: string, partyId: string, body: any): Promise<Response> {
  const party = await parties.getParty(env.DB, guildId, partyId)
  if (!party) return json({ error: 'Party not found' }, 404)
  const result = await parties.setBanlist(env.DB, guildId, partyId, party.ownerId, (body.banlist ?? '').toString())
  await trySyncEmbed(env, result.data)
  return json(result.data)
}

async function addMember(env: AppBindings, guildId: string, partyId: string, body: any): Promise<Response> {
  const targetId = (body.userId ?? '').toString().trim()
  if (!targetId) return json({ error: 'userId required' }, 400)

  const party = await parties.getParty(env.DB, guildId, partyId)
  if (!party) return json({ error: 'Party not found' }, 404)

  const existingPartyId = await parties.getUserPartyId(env.DB, guildId, targetId)
  if (existingPartyId && existingPartyId !== partyId) {
    return json({ error: `User is already in party ${existingPartyId}` }, 400)
  }

  const member = await getGuildMember(env.DISCORD_BOT_TOKEN, guildId, targetId).catch(() => null)
  if (!member?.user) return json({ error: 'User not in this guild' }, 404)

  const ign = await getUserIgn(env.DB, targetId, party.game)
  const result = await parties.forceAdd(env.DB, guildId, partyId, party.ownerId, {
    userId: targetId,
    username: member.user.username,
    displayName: member.nick ?? member.user.global_name ?? member.user.username,
    ign,
  }, rulesAccess(env))

  if (result.status === 'not_found')      return json({ error: 'Party not found' }, 404)
  if (result.status === 'already_member') return json({ error: 'Already a member' }, 400)
  if (result.status === 'in_other_party') return json({ error: 'User is already in another party' }, 400)
  if (result.status === 'full')           return json({ error: 'Party is full' }, 400)

  await trySyncEmbed(env, result.data)
  return json(result.data)
}

async function removeMemberRoute(env: AppBindings, guildId: string, partyId: string, userId: string): Promise<Response> {
  const party = await parties.getParty(env.DB, guildId, partyId)
  if (!party) return json({ error: 'Party not found' }, 404)
  const result = await parties.removeMember(env.DB, guildId, partyId, party.ownerId, userId, rulesAccess(env))
  if (result.status === 'not_found') return json({ error: 'Party not found' }, 404)
  if (result.status === 'is_owner') return json({ error: "Can't remove the owner — promote someone else first" }, 400)
  if (result.status === 'not_in')   return json({ error: 'Not in party' }, 404)
  await trySyncEmbed(env, result.data)
  return json(result.data)
}

async function approveQueuedRoute(env: AppBindings, guildId: string, partyId: string, userId: string): Promise<Response> {
  const party = await parties.getParty(env.DB, guildId, partyId)
  if (!party) return json({ error: 'Party not found' }, 404)
  const result = await parties.approveQueued(env.DB, guildId, partyId, party.ownerId, userId, rulesAccess(env))
  if (result.status === 'not_found') return json({ error: 'Party not found' }, 404)
  if (result.status === 'not_queued') return json({ error: 'Not in queue' }, 404)
  if (result.status === 'full')       return json({ error: 'Party is full' }, 400)
  await trySyncEmbed(env, result.data)
  return json(result.data)
}

async function denyQueuedRoute(env: AppBindings, guildId: string, partyId: string, userId: string): Promise<Response> {
  const party = await parties.getParty(env.DB, guildId, partyId)
  if (!party) return json({ error: 'Party not found' }, 404)
  const result = await parties.denyQueued(env.DB, guildId, partyId, party.ownerId, userId)
  if (result.status === 'not_found') return json({ error: 'Party not found' }, 404)
  if (result.status === 'not_queued') return json({ error: 'Not in queue' }, 404)
  await trySyncEmbed(env, result.data)
  return json(result.data)
}

async function promoteMemberRoute(env: AppBindings, guildId: string, partyId: string, userId: string): Promise<Response> {
  const party = await parties.getParty(env.DB, guildId, partyId)
  if (!party) return json({ error: 'Party not found' }, 404)
  const result = await parties.promoteOwner(env.DB, guildId, partyId, party.ownerId, userId, rulesAccess(env))
  if (result.status === 'not_found') return json({ error: 'Party not found' }, 404)
  if (result.status === 'already_owner') return json({ error: 'Already owner' }, 400)
  if (result.status === 'not_in')        return json({ error: 'Not in party' }, 404)
  await trySyncEmbed(env, result.data)
  return json(result.data)
}

/** Augment hover text built by the cron; `{}` until the first refresh lands. */
async function augmentTextRoute(env: AppBindings): Promise<Response> {
  const stored = await getAugmentTextJson(env.DB)
  return new Response(stored?.json ?? '{}', {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, max-age=3600' },
  })
}
