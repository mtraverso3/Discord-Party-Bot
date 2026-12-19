// Wire types for /admin/api — mirrors the shapes in ../../src/types.ts without
// pulling in the Worker-side bindings.

export interface PartyMember {
  userId: string
  username: string
  displayName: string
  ign?: string
  away?: boolean
  joinedAt: number
}

export interface QueueEntry {
  userId: string
  username: string
  displayName: string
  ign?: string
  queuedAt: number
}

export interface BanList {
  source: string[]
  pool: string[]
  assignments: Record<string, string>
}

export interface Party {
  rulesRequired: boolean
  id: string
  guildId: string
  name: string
  description: string
  game: string
  ownerId: string           // '' while the party is unclaimed
  ownerName: string
  createdBy?: string
  maxSize: number
  voiceChannelId?: string
  isClosed: boolean
  embedMessageId?: string
  embedChannelId?: string
  createdAt: number
  lastActivityAt?: number
  members: PartyMember[]
  queue: QueueEntry[]
  banlist?: BanList
}

export interface PartyTemplate {
  id: string
  rulesRequired: boolean
  label: string
  name: string
  description: string
  game: string
  maxSize: number
  voiceChannelId?: string
  banlist?: string
  /** Who runs a party started with /party host: whoever ran it, or nobody yet. */
  hostMode: 'runner' | 'unclaimed'
  /** The template /party host uses when none is named. */
  isDefault: boolean
  /** Where /party host posts it; unset = the channel the command ran in. */
  channelId?: string
  createdAt: number
  updatedAt: number
}

export interface GuildSettings {
  maxParties: number
  defaultCap: number
  customGames: string[]
  disabledGames: string[]
}

export type Audience = 'everyone' | 'granted' | 'members'
export type GrantType = 'role' | 'user' | 'discord_perm'

export interface Grant {
  type: GrantType
  id: string
  name?: string
  color?: number
  /** A role that no longer exists on the server. */
  missing?: boolean
}

export interface Permission {
  key: string
  label: string
  description: string
  group: string
  audiences: Audience[]
  /** Who always has it besides admins, e.g. "Party owner". */
  implicit: string | null
  /** Labels of permissions that include this one. */
  impliedBy: string[]
  audience: Audience
  grants: Grant[]
}

export interface PermissionsResponse {
  permissions: Permission[]
  discordPerms: { id: string; label: string }[]
  rolesAvailable: boolean
}

export interface Role {
  id: string
  name: string
  color: number
  managed: boolean
}

export interface MemberCheck {
  userId: string
  name: string | null
  rolesKnown: boolean
  roles: { id: string; name: string }[]
  results: { key: string; label: string; allowed: boolean; reason: string | null }[]
}

export interface GuildInfo {
  id: string
  name: string
  icon?: string | null
}

export interface ChannelInfo {
  id: string
  name: string
}

export interface MemberHit {
  id: string
  username: string
  displayName: string
}

export interface AuditRef {
  type: 'party' | 'user' | 'template' | 'admin' | 'note' | 'channel' | 'settings' | 'rules' | 'permission'
  id: string
  label?: string
  historyId?: number
}

export interface AuditChange {
  field: string
  from?: unknown
  to?: unknown
  added?: string[]
  removed?: string[]
}

export interface AuditEntry {
  id?: number
  ts: number
  email?: string
  /** HTTP method for dashboard actions, 'COMMAND' for Discord. */
  method: string
  path: string
  /** The fields below are only on entries recorded since they were added. */
  source?: 'dashboard' | 'discord'
  actorId?: string
  actorName?: string
  action?: string
  summary?: string
  target?: AuditRef
  details?: { refs?: AuditRef[]; changes?: AuditChange[]; reason?: string; count?: number; [key: string]: unknown }
}

export interface Admin {
  userId: string
  displayName: string
  addedBy: string | null
  addedAt: number
}

export interface UserLookup {
  userId: string
  profile: { igns: Record<string, string> }
  partyId: string | null
  partyExists: boolean
  inParty: boolean
  member: { username: string; displayName: string } | null
}

export interface UserNote {
  id: number
  body: string
  authorEmail: string | null
  createdAt: number
  updatedAt: number
}

export interface UserHistorySession extends HistorySession {
  gameCount: number
  wasOwner: boolean
  firstSeenAt: number
  lastSeenAt: number
}

export interface VoiceStatus {
  voiceChannelId: string | null
  states: { userId: string; channelId: string | null }[]
}

// ── Party history + League games ──────────────────────────────────────────────

export interface HistorySession {
  historyId: number
  guildId: string
  partyId: string
  name: string
  game: string
  ownerId: string
  ownerName: string
  maxSize: number
  createdAt: number
  endedAt?: number
  endReason?: string
}

export interface HistorySummary extends HistorySession {
  eventCount: number
  gameCount: number
  participantCount: number
}

export type HistoryEventKind =
  | 'created' | 'joined' | 'queued' | 'left' | 'dequeued' | 'removed'
  | 'promoted' | 'approved' | 'denied' | 'owner_changed'
  | 'closed' | 'opened' | 'game_changed' | 'banlist_set' | 'disbanded'
  | 'claimed'

export interface HistoryEvent {
  ts: number
  event: HistoryEventKind
  userId?: string
  displayName?: string
  detail?: Record<string, unknown>
}

export interface GameParticipant {
  puuid: string
  riotId: string
  championId: number
  championName: string
  teamId: number
  win: boolean | null
  subteam: number | null
  placement: number | null
  items: number[]
  augments: number[]
}

export interface PartyGame {
  id: number
  matchId: string
  region: string | null
  gameId: string
  reportedBy: string
  reportedAt: number
  status: 'pending' | 'resolved' | 'failed'
  resolvedAt?: number
  queueId?: number
  gameCreation?: number
  gameDuration?: number
  endResult?: string
  error?: string
  participants: GameParticipant[]
}

export interface HistoryDetail {
  session: HistorySession
  events: HistoryEvent[]
  games: PartyGame[]
}

export interface PartyGamesResponse {
  historyId: number | null
  games: PartyGame[]
}
