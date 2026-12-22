/**
 * Who can do what on a server, in one place.
 *
 * Each named permission has an audience (everyone, only those granted, or for
 * claiming, the party's own members) and a list of grants: a Discord role, a
 * single member, or members holding a Discord permission such as Manage
 * Server. Full-access admins (Discord Administrator and the server's
 * dashboard admins) pass every check.
 *
 * Party owners' powers over their own party are not permissions: callers
 * check ownership first and only ask here about powers beyond that.
 */

import type { AppBindings } from '../types'
import { isAdmin } from '../store/adminAuth'
import { getGuildPermissions } from '../store/permissions'
import { getGuildRoleInfo, getMemberRoleIds } from './discord'
import { log } from './telemetry'

// ── Catalogue ────────────────────────────────────────────────────────────────

export type Audience = 'everyone' | 'granted' | 'members'
export type SubjectType = 'role' | 'user' | 'discord_perm'

export interface Grant {
  type: SubjectType
  id: string
}

export interface PermissionState {
  audience: Audience
  grants: Grant[]
}

/** Discord permissions that can be granted by name, with their bits. */
export const DISCORD_PERMS = {
  MANAGE_GUILD: 0x20n,
  MANAGE_ROLES: 0x10000000n,
  MANAGE_CHANNELS: 0x10n,
  MANAGE_MESSAGES: 0x2000n,
  MODERATE_MEMBERS: 0x10000000000n,
} as const
export type DiscordPermName = keyof typeof DISCORD_PERMS

export const DISCORD_PERM_LABELS: Record<DiscordPermName, string> = {
  MANAGE_GUILD: 'Manage Server',
  MANAGE_ROLES: 'Manage Roles',
  MANAGE_CHANNELS: 'Manage Channels',
  MANAGE_MESSAGES: 'Manage Messages',
  MODERATE_MEMBERS: 'Timeout Members',
}

const ADMINISTRATOR = 0x8n

export type PermissionKey =
  | 'party.host' | 'party.host_command' | 'party.claim' | 'party.bump' | 'party.clear'
  | 'client.invite' | 'rules.moderate'

interface PermissionDef {
  label: string
  description: string
  group: 'Parties' | 'Desktop client' | 'Rules check'
  audiences: readonly Audience[]
  defaults: PermissionState
  /** Holders of these permissions have this one too. */
  impliedBy?: readonly PermissionKey[]
  /** Who always has it besides full-access admins, for the dashboard. */
  implicit?: string
}

export const PERMISSIONS: Record<PermissionKey, PermissionDef> = {
  'party.host': {
    label: 'Manage unclaimed parties',
    description: 'Post parties with no host, pick the host of an unclaimed party, and claim any party.',
    group: 'Parties',
    audiences: ['granted'],
    defaults: { audience: 'granted', grants: [{ type: 'discord_perm', id: 'MANAGE_GUILD' }] },
  },
  'party.host_command': {
    label: 'Post from templates',
    description: 'Post a party from a template in one step with /party host.',
    group: 'Parties',
    audiences: ['granted', 'everyone'],
    defaults: { audience: 'granted', grants: [] },
    impliedBy: ['party.host'],
    implicit: 'Through Manage unclaimed parties',
  },
  'party.claim': {
    label: 'Claim parties',
    description: 'Become the host of an unclaimed party.',
    group: 'Parties',
    audiences: ['everyone', 'members', 'granted'],
    defaults: { audience: 'everyone', grants: [] },
    impliedBy: ['party.host'],
    implicit: 'Through Manage unclaimed parties',
  },
  'party.bump': {
    label: 'Bump parties',
    description: "Use the Bump button or /party bump on a party they're in but don't host.",
    group: 'Parties',
    audiences: ['granted', 'everyone'],
    defaults: { audience: 'granted', grants: [] },
    implicit: "The party's host",
  },
  'party.clear': {
    label: 'Clear all parties',
    description: 'Disband every party on the server with /party clear.',
    group: 'Parties',
    audiences: ['granted'],
    defaults: { audience: 'granted', grants: [] },
  },
  'client.invite': {
    label: 'Invite from the desktop client',
    description: "Send League lobby invites from the desktop client for a party they don't host.",
    group: 'Desktop client',
    audiences: ['granted', 'everyone'],
    defaults: { audience: 'granted', grants: [] },
    implicit: "The party's host",
  },
  'rules.moderate': {
    label: 'Moderate the rules check',
    description: 'Post the rules panel and approve, revoke, reset or look up members with /party rules.',
    group: 'Rules check',
    audiences: ['granted'],
    defaults: { audience: 'granted', grants: [{ type: 'discord_perm', id: 'MANAGE_ROLES' }] },
  },
}
export const PERMISSION_KEYS = Object.keys(PERMISSIONS) as PermissionKey[]

export function isPermissionKey(v: unknown): v is PermissionKey {
  return typeof v === 'string' && Object.hasOwn(PERMISSIONS, v)
}

export function permissionDef(key: PermissionKey): PermissionDef {
  return PERMISSIONS[key]
}

/** The refusal shown when someone lacks `key`, naming it as the dashboard does. */
export function needsPermission(key: PermissionKey, toDo?: string): string {
  return `You need the **${PERMISSIONS[key].label}** permission on this server${toDo ? ` to ${toDo}` : ''}.`
}

export function defaultState(key: PermissionKey): PermissionState {
  const d = PERMISSIONS[key].defaults
  return { audience: d.audience, grants: d.grants.map(g => ({ ...g })) }
}

const ID_RE = /^\d{5,25}$/
export const MAX_GRANTS = 50

/** Coerce submitted or stored data into a valid state for `key`. */
export function sanitizeState(key: PermissionKey, raw: any): PermissionState {
  const def = permissionDef(key)
  const audience = def.audiences.includes(raw?.audience) ? raw.audience as Audience : def.defaults.audience
  const seen = new Set<string>()
  const grants: Grant[] = []
  for (const g of Array.isArray(raw?.grants) ? raw.grants : []) {
    const type = g?.type, id = g?.id
    const ok = (type === 'user' || type === 'role') ? typeof id === 'string' && ID_RE.test(id)
      : type === 'discord_perm' ? typeof id === 'string' && Object.hasOwn(DISCORD_PERMS, id)
      : false
    if (!ok || seen.has(`${type}:${id}`)) continue
    seen.add(`${type}:${id}`)
    grants.push({ type, id })
    if (grants.length >= MAX_GRANTS) break
  }
  return { audience, grants }
}

// ── Actors ───────────────────────────────────────────────────────────────────

/** Someone asking to do something, with what we know about them. */
export interface Actor {
  userId: string
  roleIds: string[]
  /** Discord permission bits, when the request carried them. */
  perms: bigint | null
}

/** The member behind a Discord interaction: roles and permissions come with it. */
export function actorFromInteraction(interaction: any): Actor {
  const member = interaction?.member
  const userId = (member?.user?.id ?? interaction?.user?.id ?? '') as string
  let perms: bigint | null = null
  try {
    if (member?.permissions != null) perms = BigInt(member.permissions)
  } catch { /* leave unknown */ }
  const roleIds = Array.isArray(member?.roles) ? member.roles.filter((r: unknown): r is string => typeof r === 'string') : []
  return { userId, roleIds, perms }
}

/**
 * A user known only by ID (the desktop client). Role and Discord-permission
 * grants don't match until we look the member up; user grants do.
 */
export function actorFromUser(userId: string): Actor {
  return { userId, roleIds: [], perms: null }
}

const ALL_PERMISSIONS = (1n << 64n) - 1n

/**
 * A member looked up over the REST API: their roles, and the permission bits
 * those roles add up to (the guild owner has them all). Falls back to an
 * ID-only actor when Discord can't be reached.
 */
export async function actorFromMember(env: AppBindings, guildId: string, userId: string): Promise<Actor> {
  try {
    const [roleIds, info] = await Promise.all([
      getMemberRoleIds(env.DISCORD_BOT_TOKEN, guildId, userId),
      getGuildRoleInfo(env.DISCORD_BOT_TOKEN, guildId),
    ])
    if (!roleIds) return actorFromUser(userId)
    if (info.ownerId === userId) return { userId, roleIds, perms: ALL_PERMISSIONS }
    let perms = 0n
    for (const role of info.roles) {
      if (role.id !== guildId && !roleIds.includes(role.id)) continue   // @everyone's ID is the guild's
      try { perms |= BigInt(role.permissions) } catch { /* skip a malformed role */ }
    }
    return { userId, roleIds, perms }
  } catch (e) {
    log.warn('permission member lookup failed', { guildId, userId, error: e })
    return actorFromUser(userId)
  }
}

function hasBit(perms: bigint | null, bit: bigint): boolean {
  return perms !== null && (perms & bit) === bit
}

// ── Checking ─────────────────────────────────────────────────────────────────

/** Why someone has a permission. */
export type Reason =
  | { kind: 'administrator' }        // Discord Administrator
  | { kind: 'dashboard_admin' }      // on this server's dashboard admin list
  | { kind: 'everyone' }
  | { kind: 'party_member' }
  | { kind: 'grant'; grant: Grant }
  | { kind: 'implied'; by: PermissionKey }

export interface CheckContext {
  /** In the party's roster or queue (for the 'members' audience). */
  isPartyMember?: boolean
}

/**
 * The permissions of one actor on one server. Loads the server's grants once
 * and the dashboard-admin flag at most once, however many checks are made.
 */
export class PermissionChecker {
  private admin: Promise<boolean> | null = null

  constructor(
    private readonly env: AppBindings,
    readonly guildId: string,
    readonly actor: Actor,
    private readonly states: Record<PermissionKey, PermissionState>,
  ) {}

  /** The server's audience and grants for `key`. */
  state(key: PermissionKey): PermissionState {
    return this.states[key]
  }

  /** Discord Administrator or a dashboard admin for this server. */
  async isFullAccess(): Promise<boolean> {
    if (hasBit(this.actor.perms, ADMINISTRATOR)) return true
    this.admin ??= isAdmin(this.env.DB, this.guildId, this.actor.userId)
    return this.admin
  }

  /** Why the actor has `key`, or null when they don't. */
  async explain(key: PermissionKey, ctx: CheckContext = {}): Promise<Reason | null> {
    if (hasBit(this.actor.perms, ADMINISTRATOR)) return { kind: 'administrator' }
    const direct = this.reason(key, ctx)
    if (direct) return direct
    return await this.isFullAccess() ? { kind: 'dashboard_admin' } : null
  }

  /**
   * Whether a role or Discord-permission grant could change the answer for
   * `key`: then an actor known only by ID is worth looking up.
   */
  dependsOnMember(key: PermissionKey): boolean {
    const def = PERMISSIONS[key]
    return this.states[key].grants.some(g => g.type !== 'user')
      || (def.impliedBy ?? []).some(k => this.dependsOnMember(k))
  }

  async can(key: PermissionKey, ctx: CheckContext = {}): Promise<boolean> {
    if (hasBit(this.actor.perms, ADMINISTRATOR)) return true
    if (this.matches(key, ctx)) return true
    return this.isFullAccess()
  }

  /** Audience and grants only, including implying permissions; no admin lookup. */
  private matches(key: PermissionKey, ctx: CheckContext): boolean {
    return this.reason(key, ctx) !== null
  }

  private reason(key: PermissionKey, ctx: CheckContext): Reason | null {
    const state = this.states[key]
    if (state.audience === 'everyone') return { kind: 'everyone' }
    if (state.audience === 'members' && ctx.isPartyMember) return { kind: 'party_member' }
    const grant = state.grants.find(g => this.grantMatches(g))
    if (grant) return { kind: 'grant', grant }
    for (const k of PERMISSIONS[key].impliedBy ?? []) {
      if (this.reason(k, ctx)) return { kind: 'implied', by: k }
    }
    return null
  }

  private grantMatches(g: Grant): boolean {
    switch (g.type) {
      case 'user': return g.id === this.actor.userId
      case 'role': return this.actor.roleIds.includes(g.id)
      case 'discord_perm': {
        const bit = DISCORD_PERMS[g.id as DiscordPermName]
        return bit !== undefined && hasBit(this.actor.perms, bit)
      }
    }
  }
}

export async function permissionsFor(env: AppBindings, guildId: string, actor: Actor): Promise<PermissionChecker> {
  return new PermissionChecker(env, guildId, actor, await getGuildPermissions(env.DB, guildId))
}

/**
 * One check for a user known only by ID (the desktop client). Their roles are
 * looked up only when a role or Discord-permission grant could matter.
 */
export async function canUser(env: AppBindings, guildId: string, userId: string, key: PermissionKey): Promise<boolean> {
  const states = await getGuildPermissions(env.DB, guildId)
  const quick = new PermissionChecker(env, guildId, actorFromUser(userId), states)
  const allowed = await quick.can(key)
  if (allowed || !quick.dependsOnMember(key)) return allowed
  return new PermissionChecker(env, guildId, await actorFromMember(env, guildId, userId), states).can(key)
}

/** One check, for call sites that make only one. */
export async function can(
  env: AppBindings, guildId: string, actor: Actor, key: PermissionKey, ctx?: CheckContext,
): Promise<boolean> {
  return (await permissionsFor(env, guildId, actor)).can(key, ctx)
}
