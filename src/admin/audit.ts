import type { AppBindings, GuildSettings, PartyData, PartyTemplate, RulesGate } from '../types'
import type { AuditChange, AuditRef } from '../store/audit'
import * as parties from '../store/parties'
import * as history from '../store/history'
import { getGuildSettings } from '../store/settings'
import { getTemplate } from '../store/templates'
import { listAdmins, type AdminUser } from '../store/adminAuth'
import { getUserProfile } from '../store/profiles'
import { getRulesGate } from '../store/rules'
import { getMemberDisplayName } from '../lib/discord'
import { describeRulesMember, partyRef, quoted, userRef, type AuditDescription } from '../lib/audit'
import { log } from '../lib/telemetry'
import { getGuildPermissions } from '../store/permissions'
import { isPermissionKey, permissionDef, type Grant, type PermissionState } from '../lib/permissions'
import { describeGrants, listRoles } from './permissions'

// Turns a successful dashboard mutation into a readable audit entry. The
// handlers in api.ts stay as they are: we look at the state just before the
// call (snapshot) and the response just after (describe), and diff the two.

/** What the target looked like before the handler ran. */
export interface AuditSnapshot {
  party?: PartyData
  historyId?: number | null
  parties?: { party: PartyData; historyId: number | null }[]
  settings?: GuildSettings
  template?: PartyTemplate
  admins?: AdminUser[]
  igns?: Record<string, string>
  gate?: RulesGate | null
  permission?: PermissionState
}


const PARTY_PATH = /^\/parties\/([^/]+)(\/.*)?$/
const TEMPLATE_PATH = /^\/templates\/([^/]+)(\/.*)?$/

/** Load whatever describe() will need to compare against. Best effort. */
export async function snapshotForAudit(
  env: AppBindings, guildId: string, method: string, path: string,
): Promise<AuditSnapshot> {
  if (method === 'GET' || method === 'HEAD') return {}
  const snap: AuditSnapshot = {}
  try {
    const pm = path.match(PARTY_PATH)
    if (pm) {
      const party = await parties.getParty(env.DB, guildId, pm[1]!)
      if (party) {
        snap.party = party
        snap.historyId = await history.activeSessionId(env.DB, guildId, party.id)
      }
    }
    if (path === '/clear') {
      const list = await parties.listParties(env.DB, guildId)
      snap.parties = await Promise.all(list.map(async party => ({
        party, historyId: await history.activeSessionId(env.DB, guildId, party.id),
      })))
    }
    // Compare like with like: the response is the Settings page's view, which
    // folds the access permissions back in as plain fields.
    if (path === '/settings') snap.settings = await getGuildSettings(env.DB, guildId)
    const tm = path.match(TEMPLATE_PATH)
    if (tm) snap.template = await getTemplate(env.DB, guildId, tm[1]!) ?? undefined
    if (/^\/admins\/[^/]+$/.test(path)) snap.admins = await listAdmins(env.DB, guildId)
    const um = path.match(/^\/users\/([^/]+)\/profile$/)
    if (um) snap.igns = (await getUserProfile(env.DB, um[1]!)).igns
    if (path === '/rules/connect') snap.gate = await getRulesGate(env.DB, guildId)
    const perm = path.match(/^\/permissions\/([a-z_.]+)$/)?.[1]
    if (perm && isPermissionKey(perm)) snap.permission = (await getGuildPermissions(env.DB, guildId))[perm]
  } catch (e) {
    log.warn('audit snapshot failed', { guildId, error: e })
  }
  return snap
}

// ── Diffs ─────────────────────────────────────────────────────────────────────

const FIELD_LABELS: Record<string, string> = {
  name: 'name',
  label: 'label',
  description: 'description',
  maxSize: 'player cap',
  game: 'game',
  voiceChannelId: 'voice channel',
  channelId: 'channel',
  rulesRequired: 'rules check',
  banlist: 'banlist',
  hostMode: 'host mode',
  isDefault: 'default template',
  maxParties: 'max parties',
  defaultCap: 'default cap',
  customGames: 'custom games',
  disabledGames: 'disabled games',
  enabled: 'rules check',
  defaultRequired: 'rules check by default',
}

export function fieldLabel(field: string): string {
  return FIELD_LABELS[field] ?? field
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}

/** Compare the listed fields of two objects. Arrays become added/removed. */
export function diffFields(before: any, after: any, fields: string[]): AuditChange[] {
  const out: AuditChange[] = []
  if (!before || !after) return out
  for (const field of fields) {
    const a = before[field]
    const b = after[field]
    if (same(a, b)) continue
    if (Array.isArray(a) || Array.isArray(b)) {
      const from = (Array.isArray(a) ? a : []).map(String)
      const to = (Array.isArray(b) ? b : []).map(String)
      const added = to.filter(x => !from.includes(x))
      const removed = from.filter(x => !to.includes(x))
      if (added.length || removed.length) out.push({ field, added, removed })
      continue
    }
    out.push({ field, from: a ?? null, to: b ?? null })
  }
  return out
}

function changedList(changes: AuditChange[]): string {
  return changes.map(c => fieldLabel(c.field)).join(', ')
}

function banSource(p?: PartyData): string[] {
  return p?.banlist?.source ?? []
}

function templateBanlist(t?: { banlist?: string }): string[] {
  return (t?.banlist ?? '').split('\n').map(s => s.trim()).filter(Boolean)
}

/** Name of a member or queued user as the party knew them. */
function personIn(party: PartyData | undefined, userId: string): string | undefined {
  return party?.members.find(m => m.userId === userId)?.displayName
    ?? party?.queue.find(q => q.userId === userId)?.displayName
    ?? (party?.ownerId === userId ? party.ownerName : undefined)
}

async function memberName(env: AppBindings, guildId: string, userId: string): Promise<string | undefined> {
  try {
    return (await getMemberDisplayName(env.DISCORD_BOT_TOKEN, guildId, userId)) ?? undefined
  } catch {
    return undefined
  }
}

const PARTY_FIELDS = ['name', 'description', 'maxSize', 'game', 'voiceChannelId', 'rulesRequired']
const TEMPLATE_FIELDS = ['label', 'name', 'description', 'game', 'maxSize', 'voiceChannelId', 'channelId', 'rulesRequired', 'hostMode', 'isDefault']
const SETTINGS_FIELDS = ['maxParties', 'defaultCap', 'customGames', 'disabledGames']

// ── Describe ──────────────────────────────────────────────────────────────────

export interface DescribeInput {
  env: AppBindings
  guildId: string
  method: string
  path: string
  body: any
  before: AuditSnapshot
  /** Parsed JSON body of the successful response (undefined if not JSON). */
  result: any
}

/**
 * A readable description of a successful dashboard mutation. Falls back to
 * `METHOD /path` for anything it doesn't know, so nothing goes unrecorded.
 */
export async function describeAdminAction(input: DescribeInput): Promise<AuditDescription> {
  try {
    return (await describe(input)) ?? fallback(input)
  } catch (e) {
    log.warn('audit describe failed', { guildId: input.guildId, error: e })
    return fallback(input)
  }
}

function fallback({ method, path }: DescribeInput): AuditDescription {
  return { action: 'other', summary: `${method} ${path}` }
}

async function describe(input: DescribeInput): Promise<AuditDescription | null> {
  const { env, guildId, method, path, body, before, result } = input

  if (path === '/clear') {
    const cleared = before.parties ?? []
    const count = typeof result?.count === 'number' ? result.count : cleared.length
    return {
      action: 'party.clear',
      summary: `Cleared all parties (${count})`,
      details: { count, refs: cleared.map(c => partyRef(c.party, c.historyId)) },
    }
  }

  if (path === '/settings' && method === 'PATCH') {
    const changes = diffFields(before.settings, result, SETTINGS_FIELDS)
    return {
      action: 'settings.update',
      summary: changes.length ? `Updated settings: ${changedList(changes)}` : 'Saved settings with no changes',
      target: { type: 'settings', id: guildId, label: 'Settings' },
      details: changes.length ? { changes } : undefined,
    }
  }

  if (path === '/admins' && method === 'POST') {
    const id = (body?.userId ?? '').toString().trim()
    const label = (Array.isArray(result) ? result.find((a: AdminUser) => a.userId === id)?.displayName : undefined)
      || body?.displayName || undefined
    return {
      action: 'admin.add',
      summary: `Added ${label ?? id} as a dashboard admin`,
      target: userRef(id, label),
    }
  }
  const am = path.match(/^\/admins\/([^/]+)$/)
  if (am && method === 'DELETE') {
    const id = am[1]!
    const label = before.admins?.find(a => a.userId === id)?.displayName || undefined
    return {
      action: 'admin.remove',
      summary: `Removed ${label ?? id} as a dashboard admin`,
      target: userRef(id, label),
    }
  }

  // ── Templates
  if (path === '/templates' && method === 'POST') {
    return {
      action: 'template.create',
      summary: `Created template ${quoted(result?.label, 'a template')}`,
      target: { type: 'template', id: String(result?.id ?? ''), label: result?.label },
    }
  }
  const tm = path.match(TEMPLATE_PATH)
  if (tm) {
    const id = tm[1]!
    const sub = tm[2] ?? ''
    const t = before.template
    const tref: AuditRef = { type: 'template', id, label: t?.label }
    if (sub === '' && method === 'PATCH') {
      const changes = diffFields(t, result, TEMPLATE_FIELDS)
      const bans = diffFields({ banlist: templateBanlist(t) }, { banlist: templateBanlist(result) }, ['banlist'])
      const all = [...changes, ...bans]
      return {
        action: 'template.update',
        summary: all.length
          ? `Edited template ${quoted(result?.label ?? t?.label, id)}: ${changedList(all)}`
          : `Saved template ${quoted(t?.label, id)} with no changes`,
        target: { ...tref, label: result?.label ?? t?.label },
        details: all.length ? { changes: all } : undefined,
      }
    }
    if (sub === '' && method === 'DELETE') {
      return { action: 'template.delete', summary: `Deleted template ${quoted(t?.label, id)}`, target: tref }
    }
    if (sub === '/apply' && method === 'POST') {
      const created = await createdParty(env, guildId, result)
      return {
        action: 'party.create',
        summary: `Started party ${quoted(result?.name, created.ref.id)} from template ${quoted(t?.label, id)}${created.ownerNote}`,
        target: created.ref,
        details: { refs: [tref, ...created.refs] },
      }
    }
  }

  // ── Parties
  if (path === '/parties' && method === 'POST') {
    const created = await createdParty(env, guildId, result)
    return {
      action: 'party.create',
      summary: `Created party ${quoted(result?.name, created.ref.id)}${created.ownerNote}`,
      target: created.ref,
      details: created.refs.length ? { refs: created.refs } : undefined,
    }
  }
  const pm = path.match(PARTY_PATH)
  if (pm) {
    const partyId = pm[1]!
    const sub = pm[2] ?? ''
    const p = before.party
    const ref = partyRef(p ?? { id: partyId, name: '' }, before.historyId)
    const name = quoted(p?.name, partyId)

    if (sub === '' && method === 'PATCH') {
      const changes = diffFields(p, result, PARTY_FIELDS)
      const renamed = changes.find(c => c.field === 'name')
      const summary = !changes.length
        ? `Saved party ${name} with no changes`
        : renamed && changes.length === 1
          ? `Renamed party ${name} to ${quoted(String(renamed.to ?? ''), partyId)}`
          : `Edited party ${name}: ${changedList(changes)}`
      return {
        action: 'party.update',
        summary,
        target: { ...ref, label: result?.name ?? p?.name },
        details: changes.length ? { changes } : undefined,
      }
    }
    if (sub === '' && method === 'DELETE') return { action: 'party.disband', summary: `Disbanded party ${name}`, target: ref }
    if (sub === '/close') return { action: 'party.close', summary: `Closed party ${name}`, target: ref }
    if (sub === '/open') return { action: 'party.open', summary: `Opened party ${name}`, target: ref }
    if (sub === '/bump') {
      const channelId = (body?.channelId ?? '').toString().trim() || p?.embedChannelId
      return {
        action: 'party.bump',
        summary: `Reposted the message for party ${name}`,
        target: ref,
        details: channelId ? { refs: [{ type: 'channel', id: channelId }] } : undefined,
      }
    }
    if (sub === '/banlist') {
      const changes = diffFields({ banlist: banSource(p) }, { banlist: banSource(result) }, ['banlist'])
      const c = changes[0]
      const bits = c ? [c.added?.length ? `+${c.added.join(', +')}` : '', c.removed?.length ? `-${c.removed.join(', -')}` : ''].filter(Boolean).join(', ') : ''
      return {
        action: 'party.banlist',
        summary: bits ? `Updated the banlist for party ${name} (${clip(bits, 120)})` : `Saved the banlist for party ${name} with no changes`,
        target: ref,
        details: changes.length ? { changes } : undefined,
      }
    }
    if (sub === '/members' && method === 'POST') {
      const id = (body?.userId ?? '').toString().trim()
      const label = personIn(result, id)
      return {
        action: 'party.member.add',
        summary: `Added ${label ?? id} to party ${name}`,
        target: ref,
        details: { refs: [userRef(id, label)] },
      }
    }
    const mm = sub.match(/^\/members\/([^/]+)(\/.*)?$/)
    if (mm) {
      const id = mm[1]!
      const label = personIn(p, id)
      const u = userRef(id, label)
      const who = label ?? id
      if (mm[2] === '/approve') return { action: 'party.queue.approve', summary: `Let ${who} into party ${name} from the queue`, target: ref, details: { refs: [u] } }
      if (mm[2] === '/promote') return { action: 'party.promote', summary: `Made ${who} the owner of party ${name}`, target: ref, details: { refs: [u] } }
      if (!mm[2] && method === 'DELETE') return { action: 'party.member.remove', summary: `Removed ${who} from party ${name}`, target: ref, details: { refs: [u] } }
    }
    const qmv = sub.match(/^\/queue\/([^/]+)\/move$/)
    if (qmv) {
      const id = qmv[1]!
      const label = personIn(p, id)
      const direction = body?.direction === 'up' ? 'up' : 'down'
      return {
        action: 'party.queue.move',
        summary: `Moved ${label ?? id} ${direction} the queue of party ${name}`,
        target: ref,
        details: { refs: [userRef(id, label)], direction },
      }
    }
    const qm = sub.match(/^\/queue\/([^/]+)$/)
    if (qm && method === 'DELETE') {
      const id = qm[1]!
      const label = personIn(p, id)
      return { action: 'party.queue.deny', summary: `Turned ${label ?? id} away from party ${name}`, target: ref, details: { refs: [userRef(id, label)] } }
    }
  }

  // ── Users
  const um = path.match(/^\/users\/([^/]+)(\/.*)?$/)
  if (um) {
    const userId = um[1]!
    const op = um[2] ?? ''
    const label = await memberName(env, guildId, userId)
    const target = userRef(userId, label)
    const who = label ?? userId
    if (op === '/profile') {
      const game = (body?.game ?? '').toString()
      const from = before.igns?.[game] ?? null
      const to = result?.igns?.[game] ?? null
      return {
        action: 'user.ign',
        summary: to ? `Set ${who}'s ${game} IGN to ${to}` : `Cleared ${who}'s ${game} IGN`,
        target,
        details: { changes: [{ field: `ign:${game}`, from, to }] },
      }
    }
    if (op === '/notes' && method === 'POST') return { action: 'user.note.add', summary: `Added a note on ${who}`, target }
    if (/^\/notes\/\d+$/.test(op)) {
      return method === 'DELETE'
        ? { action: 'user.note.delete', summary: `Deleted a note on ${who}`, target }
        : { action: 'user.note.update', summary: `Edited a note on ${who}`, target }
    }
  }

  // ── Permissions
  const permKey = path.match(/^\/permissions\/([a-z_.]+)$/)?.[1]
  if (permKey && method === 'PATCH' && isPermissionKey(permKey)) {
    return describePermissionChange(env, guildId, permKey, before.permission, result)
  }

  // ── Rules check
  if (path === '/rules/connect') {
    const after = { enabled: body?.enabled === undefined ? true : body.enabled === true, defaultRequired: body?.defaultRequired }
    const was = { enabled: before.gate?.enabled ?? false, defaultRequired: before.gate?.defaultRequired }
    if (after.defaultRequired === undefined) after.defaultRequired = was.defaultRequired
    const changes = diffFields(was, after, ['enabled', 'defaultRequired'])
    const summary = changes.length === 0
      ? 'Saved rules check settings with no changes'
      : changes.length === 1 && changes[0]!.field === 'enabled'
        ? (after.enabled ? 'Turned the rules check on' : 'Turned the rules check off')
        : `Updated rules check settings: ${changedList(changes)}`
    return { action: 'rules.settings', summary, target: { type: 'rules', id: guildId, label: 'Rules check' }, details: changes.length ? { changes } : undefined }
  }
  if (path === '/rules/publish') {
    const version = result?.version
    const requeue = body?.requireReapproval === true
    return {
      action: 'rules.publish',
      summary: `Published rules version ${version ?? '?'}${requeue ? ' and asked members to retake the check' : ''}`,
      target: { type: 'rules', id: guildId, label: 'Rules check' },
      details: { version, requireReapproval: requeue },
    }
  }
  if (path === '/rules/post') {
    const channelId = (body?.channelId ?? '').toString().trim()
    return {
      action: 'rules.post',
      summary: 'Posted the rules check message',
      target: { type: 'rules', id: guildId, label: 'Rules check' },
      details: channelId ? { refs: [{ type: 'channel', id: channelId }] } : undefined,
    }
  }
  const rm = path.match(/^\/rules\/members\/(\d{5,20})\/(approve|revoke|reset)$/)
  if (rm) {
    const userId = rm[1]!
    const label = await memberName(env, guildId, userId)
    const reason = (body?.reason ?? '').toString().trim().slice(0, 500) || undefined
    return describeRulesMember(rm[2] as 'approve' | 'revoke' | 'reset', userRef(userId, label), reason)
  }

  return null
}

const AUDIENCE_TEXT: Record<string, string> = {
  everyone: 'everyone', granted: 'only those granted', members: 'party members',
}

async function describePermissionChange(
  env: AppBindings, guildId: string, key: Parameters<typeof permissionDef>[0],
  before: PermissionState | undefined, result: any,
): Promise<AuditDescription> {
  const label = permissionDef(key).label
  const target: AuditRef = { type: 'permission', id: key, label }
  const after: { audience?: string; grants?: (Grant & { name?: string })[] } = result ?? {}
  const id = (g: Grant) => `${g.type}:${g.id}`
  const was = new Set((before?.grants ?? []).map(id))
  const now = new Set((after.grants ?? []).map(id))
  const roles = await listRoles(env, guildId)
  const removedGrants = (before?.grants ?? []).filter(g => !now.has(id(g)))
  const removedNamed = await describeGrants(env, guildId, removedGrants, roles)
  const name = (g: Grant & { name?: string }) => g.type === 'role' ? `@${g.name ?? g.id}` : g.name ?? g.id
  const added = (after.grants ?? []).filter(g => !was.has(id(g))).map(name)
  const removed = removedNamed.map(name)

  const changes: AuditChange[] = []
  const parts: string[] = []
  if (added.length || removed.length) {
    changes.push({ field: 'grants', added, removed })
    if (added.length) parts.push(`added ${added.join(', ')}`)
    if (removed.length) parts.push(`removed ${removed.join(', ')}`)
  }
  if (before && after.audience && before.audience !== after.audience) {
    changes.push({ field: 'audience', from: before.audience, to: after.audience })
    parts.push(`set it to ${AUDIENCE_TEXT[after.audience] ?? after.audience}`)
  }
  return {
    action: 'permission.update',
    summary: parts.length ? `Changed ${label}: ${parts.join('; ')}` : `Saved ${label} with no changes`,
    target,
    details: changes.length ? { changes } : undefined,
  }
}

async function createdParty(env: AppBindings, guildId: string, party: any): Promise<{ ref: AuditRef; refs: AuditRef[]; ownerNote: string }> {
  const id = String(party?.id ?? '')
  const historyId = id ? await history.activeSessionId(env.DB, guildId, id).catch(() => null) : null
  const ref = partyRef({ id, name: party?.name ?? '' }, historyId)
  if (!party?.ownerId) return { ref, refs: [], ownerNote: ' (unclaimed)' }
  return {
    ref,
    refs: [userRef(party.ownerId, party.ownerName)],
    ownerNote: party.ownerName ? ` for ${party.ownerName}` : '',
  }
}

function clip(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + '…' : s
}
