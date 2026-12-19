import { rulesErrorMessage } from '../lib/rules'
import type { AppBindings, DashboardActor } from '../types'
import { handlePermissionsAdmin } from './permissions'
import { recordAudit } from '../lib/audit'
import { describeAdminAction, snapshotForAudit } from './audit'
import { getAdminDisplayName, isAdmin } from '../store/adminAuth'
import { handleRulesAdmin } from './rules'
import { clientIp, rateLimited } from '../lib/rate-limit'
import { maintenanceResponse } from '../lib/maintenance'
import { log, routeOf } from '../lib/telemetry'
import { json, matchRoute, type Route } from './router'
import { guildlessRoutes, serverRoutes } from './routes/server'
import { partyRoutes } from './routes/parties'
import { templateRoutes } from './routes/templates'
import { userRoutes } from './routes/users'

export const ADMIN_ROUTES: readonly Route[] = [...guildlessRoutes, ...serverRoutes, ...partyRoutes, ...templateRoutes, ...userRoutes]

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
  const guildless = method === 'GET' && matchRoute(guildlessRoutes, method, path) !== null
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
      return json({ error: 'Forbidden — no longer a dashboard admin on this server' }, 403)
    }
    // Managing the allow-list (adding/removing admins) is reserved to super admins.
    const isAdminMutation = path === '/admins' && method === 'POST'
      || /^\/admins\/[^/]+$/.test(path) && method === 'DELETE'
    if (isAdminMutation) {
      return json({ error: 'Only super admins can change the dashboard admins' }, 403)
    }
  }

  const body = !path.startsWith('/rules/') && (method === 'POST' || method === 'PATCH') && req.headers.get('content-type')?.includes('json')
    ? await req.json<any>().catch(() => ({}))
    : {}

  // Changes are made, and recorded in party history and the audit log, as the
  // admin who made them.
  const mutating = method !== 'GET' && method !== 'HEAD'
  const actorName = mutating && identity.userId && guildId
    ? (await getAdminDisplayName(env.DB, guildId, identity.userId).catch(() => null)) || undefined
    : undefined
  const actor: DashboardActor = {
    kind: 'dashboard',
    ...(identity.userId ? { userId: identity.userId } : {}),
    name: actorName ?? email ?? identity.userId ?? 'Dashboard',
  }

  const route = async (): Promise<Response> => {
    // The rules routes read the request body themselves.
    if (path.startsWith('/rules/')) return handleRulesAdmin(req, env, guildId!, path, email || identity.userId || 'Dashboard')
    const found = matchRoute(guildId ? ADMIN_ROUTES : guildlessRoutes, method, path)
    if (found) {
      return found.handler({ req, env, url, guildId: guildId ?? '', body, identity, email, actor, params: found.params })
    }
    if (guildId) {
      const permRes = await handlePermissionsAdmin(env, guildId, method, path, url, body, email || identity.userId || null)
      if (permRes) return permRes
    }
    return json({ error: 'Not found' }, 404)
  }

  // Central audit trail: every successful mutation, attributed to the admin
  // and described from the state just before and the response just after.
  const audited = !!guildId && mutating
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













































