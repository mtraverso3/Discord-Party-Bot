// Dashboard API for the Permissions page: list every permission with who has
// it, change one, list the server's roles, and check one member.

import type { AppBindings } from '../types'
import {
  DISCORD_PERM_LABELS, PERMISSION_KEYS, PermissionChecker, actorFromMember, isPermissionKey, permissionDef,
  sanitizeState, MAX_GRANTS, type Grant, type PermissionKey, type PermissionState, type Reason,
} from '../lib/permissions'
import { getGuildPermissions, setGuildPermission } from '../store/permissions'
import { getGuildRoleInfo, getMemberDisplayName, type GuildRole } from '../lib/discord'
import { log } from '../lib/telemetry'
import { resolveNames } from '../lib/names'

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status })
}

/** The server's roles, highest first, without @everyone. Null when Discord can't say. */
export async function listRoles(env: AppBindings, guildId: string): Promise<GuildRole[] | null> {
  try {
    const { roles } = await getGuildRoleInfo(env.DISCORD_BOT_TOKEN, guildId)
    return roles.filter(r => r.id !== guildId).sort((a, b) => b.position - a.position)
  } catch (e) {
    log.warn('role list failed', { guildId, error: e })
    return null
  }
}

export interface GrantView extends Grant {
  name?: string
  color?: number
  /** A role that no longer exists on the server. */
  missing?: boolean
}

async function userName(env: AppBindings, guildId: string, userId: string): Promise<string | undefined> {
  return (await getMemberDisplayName(env.DISCORD_BOT_TOKEN, guildId, userId).catch(() => null)) ?? undefined
}

/**
 * Grants with names: role names and colours, member names, permission labels.
 * Member names come from `names` when given, else are resolved here in one go.
 */
export async function describeGrants(
  env: AppBindings, guildId: string, grants: Grant[], roles: GuildRole[] | null, names?: Record<string, string>,
): Promise<GrantView[]> {
  const userIds = grants.filter(g => g.type === 'user').map(g => g.id)
  const memberNames = names ?? (userIds.length ? await resolveNames(env, guildId, userIds) : {})
  return grants.map((g): GrantView => {
    if (g.type === 'role') {
      const role = roles?.find(r => r.id === g.id)
      return role ? { ...g, name: role.name, color: role.color } : { ...g, missing: roles !== null }
    }
    if (g.type === 'discord_perm') return { ...g, name: DISCORD_PERM_LABELS[g.id as keyof typeof DISCORD_PERM_LABELS] }
    return { ...g, name: memberNames[g.id] }
  })
}

async function permissionView(
  env: AppBindings, guildId: string, key: PermissionKey, state: PermissionState, roles: GuildRole[] | null,
  names?: Record<string, string>,
) {
  const def = permissionDef(key)
  return {
    key,
    label: def.label,
    description: def.description,
    group: def.group,
    audiences: def.audiences,
    implicit: def.implicit ?? null,
    impliedBy: (def.impliedBy ?? []).map(k => permissionDef(k).label),
    audience: state.audience,
    grants: await describeGrants(env, guildId, state.grants, roles, names),
  }
}

async function listPermissions(env: AppBindings, guildId: string): Promise<Response> {
  const [states, roles] = await Promise.all([getGuildPermissions(env.DB, guildId), listRoles(env, guildId)])
  // One name lookup for every member granted anything, not one per grant.
  const userIds = PERMISSION_KEYS.flatMap(k => states[k].grants.filter(g => g.type === 'user').map(g => g.id))
  const names = await resolveNames(env, guildId, userIds)
  return json({
    permissions: await Promise.all(PERMISSION_KEYS.map(k => permissionView(env, guildId, k, states[k], roles, names))),
    discordPerms: Object.entries(DISCORD_PERM_LABELS).map(([id, label]) => ({ id, label })),
    rolesAvailable: roles !== null,
  })
}

async function updatePermission(
  env: AppBindings, guildId: string, key: string, body: any, actor: string | null,
): Promise<Response> {
  if (!isPermissionKey(key)) return json({ error: 'Unknown permission' }, 404)
  const def = permissionDef(key)
  if (!def.audiences.includes(body?.audience)) {
    return json({ error: `audience must be one of ${def.audiences.join(', ')}` }, 400)
  }
  if (!Array.isArray(body?.grants)) return json({ error: 'grants must be an array' }, 400)
  if (body.grants.length > MAX_GRANTS) return json({ error: `At most ${MAX_GRANTS} grants per permission` }, 400)

  const clean = sanitizeState(key, body)
  if (clean.grants.length !== body.grants.length) {
    return json({ error: 'Each grant needs a type (role, user or discord_perm) and a valid ID, with no duplicates' }, 400)
  }
  // A role must exist here; a pasted ID from another server would never match anyway.
  const roles = await listRoles(env, guildId)
  // A deleted role already on the list may stay until someone removes it.
  const before = (await getGuildPermissions(env.DB, guildId))[key]
  const isNewUnknownRole = (g: Grant) => g.type === 'role' && !roles!.some(r => r.id === g.id)
    && !before.grants.some(b => b.type === 'role' && b.id === g.id)
  if (roles && clean.grants.some(isNewUnknownRole)) {
    return json({ error: "That role isn't on this server" }, 400)
  }

  const saved = await setGuildPermission(env.DB, guildId, key, clean, actor)
  return json(await permissionView(env, guildId, key, saved, roles))
}

const REASON_TEXT = (r: Reason, roles: GuildRole[] | null): string => {
  switch (r.kind) {
    case 'administrator': return 'Discord Administrator'
    case 'dashboard_admin': return 'Dashboard admin'
    case 'everyone': return 'Everyone has it'
    case 'party_member': return 'Party members'
    case 'implied': return `Through ${permissionDef(r.by).label}`
    case 'grant': {
      const g = r.grant
      if (g.type === 'user') return 'Granted by name'
      if (g.type === 'role') return `Role ${roles?.find(x => x.id === g.id)?.name ?? g.id}`
      return `${DISCORD_PERM_LABELS[g.id as keyof typeof DISCORD_PERM_LABELS] ?? g.id} permission`
    }
  }
}

/** Every permission for one member, with the reason they have it. */
async function checkMember(env: AppBindings, guildId: string, userId: string | null): Promise<Response> {
  if (!userId || !/^\d{5,25}$/.test(userId)) return json({ error: 'user must be a Discord user ID' }, 400)
  const [actor, states, roles, name] = await Promise.all([
    actorFromMember(env, guildId, userId),
    getGuildPermissions(env.DB, guildId),
    listRoles(env, guildId),
    userName(env, guildId, userId),
  ])
  const checker = new PermissionChecker(env, guildId, actor, states)
  const results = await Promise.all(PERMISSION_KEYS.map(async key => {
    const reason = await checker.explain(key)
    return { key, label: permissionDef(key).label, allowed: reason !== null, reason: reason ? REASON_TEXT(reason, roles) : null }
  }))
  return json({
    userId,
    name: name ?? null,
    // Null perms means Discord couldn't tell us their roles.
    rolesKnown: actor.perms !== null,
    roles: actor.roleIds.map(id => ({ id, name: roles?.find(r => r.id === id)?.name ?? id })),
    results,
  })
}

/** Routes under /permissions and /roles; null for anything else. */
export async function handlePermissionsAdmin(
  env: AppBindings, guildId: string, method: string, path: string, url: URL, body: any, actor: string | null,
): Promise<Response | null> {
  if (path === '/roles' && method === 'GET') {
    const roles = await listRoles(env, guildId)
    if (!roles) return json({ error: "Couldn't load this server's roles from Discord" }, 502)
    return json(roles.map(({ id, name, color, managed }) => ({ id, name, color, managed })))
  }
  if (path === '/permissions' && method === 'GET') return listPermissions(env, guildId)
  if (path === '/permissions/check' && method === 'GET') return checkMember(env, guildId, url.searchParams.get('user'))
  const m = path.match(/^\/permissions\/([a-z_.]+)$/)
  if (m && method === 'PATCH') return updatePermission(env, guildId, m[1]!, body, actor)
  return null
}
