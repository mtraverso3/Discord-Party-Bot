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
}

export const PERMISSIONS: Record<PermissionKey, PermissionDef> = {
  'party.host': {
    label: 'Host parties',
    description: 'Post unclaimed parties, hand an unclaimed party to someone, and claim any party.',
    group: 'Parties',
    audiences: ['granted'],
    defaults: { audience: 'granted', grants: [{ type: 'discord_perm', id: 'MANAGE_GUILD' }] },
  },
  'party.host_command': {
    label: 'Use /party host',
    description: "Post a party from the server's default template in one step.",
    group: 'Parties',
    audiences: ['granted', 'everyone'],
    defaults: { audience: 'granted', grants: [] },
    impliedBy: ['party.host'],
  },
  'party.claim': {
    label: 'Claim parties',
    description: 'Take over an unclaimed party and become its owner.',
    group: 'Parties',
    audiences: ['everyone', 'members', 'granted'],
    defaults: { audience: 'everyone', grants: [] },
    impliedBy: ['party.host'],
  },
  'party.bump': {
    label: 'Bump parties',
    description: "Bump a party they are in but don't own. Owners can always bump their own.",
    group: 'Parties',
    audiences: ['granted', 'everyone'],
    defaults: { audience: 'granted', grants: [] },
  },
  'party.clear': {
    label: 'Clear all parties',
    description: 'Disband every party on the server with /party clear.',
    group: 'Parties',
    audiences: ['granted'],
    defaults: { audience: 'granted', grants: [] },
  },
  'client.invite': {
    label: 'Desktop client invites',
    description: "Send League lobby invites from the desktop client for a party they don't own.",
    group: 'Desktop client',
    audiences: ['granted', 'everyone'],
    defaults: { audience: 'granted', grants: [] },
  },
  'rules.moderate': {
    label: 'Moderate rules check',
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

function hasBit(perms: bigint | null, bit: bigint): boolean {
  return perms !== null && (perms & bit) === bit
}

// ── Checking ─────────────────────────────────────────────────────────────────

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

  async can(key: PermissionKey, ctx: CheckContext = {}): Promise<boolean> {
    if (hasBit(this.actor.perms, ADMINISTRATOR)) return true
    if (this.matches(key, ctx)) return true
    return this.isFullAccess()
  }

  /** Audience and grants only, including implying permissions; no admin lookup. */
  private matches(key: PermissionKey, ctx: CheckContext): boolean {
    const state = this.states[key]
    if (state.audience === 'everyone') return true
    if (state.audience === 'members' && ctx.isPartyMember) return true
    if (state.grants.some(g => this.grantMatches(g))) return true
    const def = PERMISSIONS[key]
    return (def.impliedBy ?? []).some(k => this.matches(k, ctx))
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

/** One check, for call sites that make only one. */
export async function can(
  env: AppBindings, guildId: string, actor: Actor, key: PermissionKey, ctx?: CheckContext,
): Promise<boolean> {
  return (await permissionsFor(env, guildId, actor)).can(key, ctx)
}
