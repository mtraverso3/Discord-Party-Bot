import { log, routeOf } from './telemetry'

const BASE = 'https://discord.com/api/v10'

/**
 * A Discord ID as a URL path segment. IDs reach these helpers from request
 * bodies and query strings, and the URL parser resolves `..`, so an ID like
 * `../../<other guild>/members/<user>` would otherwise point the bot's own
 * token at another guild. Real IDs are digits; anything that isn't a plain
 * token is refused before a request is made.
 */
function seg(id: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`invalid Discord ID: ${JSON.stringify(id).slice(0, 40)}`)
  return id
}

// Discord throttles per message and per channel, and an embed can take a burst
// of edits (joins, BRB toggles, bumps) before something important like the
// disband tombstone lands. Without this a 429 is just a failed request the
// caller logs and forgets, leaving the message stale on screen. Waits come
// from Discord's own Retry-After header and are bounded, since this runs
// inside a Worker.
const RATE_LIMIT_RETRIES = 2
const MAX_RETRY_WAIT_MS = 5000

/** Retry-After in ms, or null when it's absent or longer than we'll wait. */
function retryAfterMs(res: Response): number | null {
  const header = res.headers.get('retry-after')
  if (!header) return null
  const ms = Number(header) * 1000
  if (!Number.isFinite(ms) || ms < 0 || ms > MAX_RETRY_WAIT_MS) return null
  return ms
}

async function discordFetch(token: string, path: string, init: RequestInit = {}): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: {
        Authorization: `Bot ${token}`,
        'Content-Type': 'application/json',
        ...(init.headers ?? {}),
      },
    })
    // Only the header is read, so the body is still intact for the caller.
    const wait = res.status === 429 && attempt < RATE_LIMIT_RETRIES ? retryAfterMs(res) : null
    if (wait === null) return res
    // Release the connection before waiting: a Worker gets six, and a burst of
    // parallel lookups holding unread 429s stalls until the runtime cancels them.
    await res.body?.cancel()
    // Debug, not warn: the retry handles it, and a burst of lookups used to
    // flood the warnings with one line per member. A request that still fails
    // after the retries is reported by its caller.
    log.debug('Discord rate-limited, retrying', { route: routeOf(path.split('?')[0]!), waitMs: wait, attempt: attempt + 1 })
    await new Promise(resolve => setTimeout(resolve, wait))
  }
}

export async function postMessage(
  token: string,
  channelId: string,
  body: unknown,
): Promise<{ id: string; channel_id: string }> {
  const res = await discordFetch(token, `/channels/${seg(channelId)}/messages`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`postMessage failed: ${await res.text()}`)
  return res.json<{ id: string; channel_id: string }>()
}

/** Send a new message in reply to an interaction that was already acknowledged. */
export async function postInteractionReply(
  token: string, applicationId: string, interactionToken: string, body: unknown,
): Promise<void> {
  const res = await discordFetch(token, `/webhooks/${seg(applicationId)}/${encodeURIComponent(interactionToken)}`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`postInteractionReply failed: ${res.status} ${await res.text()}`)
}

export async function openDmChannel(token: string, userId: string): Promise<{ id: string }> {
  const res = await discordFetch(token, '/users/@me/channels', {
    method: 'POST',
    body: JSON.stringify({ recipient_id: userId }),
  })
  if (!res.ok) throw new Error(`openDmChannel failed: ${res.status}`)
  return res.json<{ id: string }>()
}

/** Throws when the user can't be reached, e.g. DMs closed or no shared server. */
export async function sendDirectMessage(token: string, userId: string, body: unknown): Promise<void> {
  const channel = await openDmChannel(token, userId)
  await postMessage(token, channel.id, body)
}

export async function editMessage(
  token: string,
  channelId: string,
  messageId: string,
  body: unknown,
): Promise<void> {
  const res = await discordFetch(token, `/channels/${seg(channelId)}/messages/${seg(messageId)}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`editMessage failed: ${await res.text()}`)
}

export async function deleteMessage(
  token: string,
  channelId: string,
  messageId: string,
): Promise<void> {
  await discordFetch(token, `/channels/${seg(channelId)}/messages/${seg(messageId)}`, { method: 'DELETE' })
}

export interface ChannelMessage {
  id: string
  author?: { id: string; bot?: boolean }
  embeds?: Array<{ timestamp?: string; footer?: { text?: string } }>
}

/** Most recent messages in a channel, newest first. Needs READ_MESSAGE_HISTORY. */
export async function getChannelMessages(
  token: string,
  channelId: string,
  limit: number,
): Promise<ChannelMessage[]> {
  const res = await discordFetch(token, `/channels/${seg(channelId)}/messages?limit=${limit}`)
  if (!res.ok) throw new Error(`getChannelMessages failed: ${res.status}`)
  return res.json<ChannelMessage[]>()
}

export async function getGuildMember(
  token: string,
  guildId: string,
  userId: string,
): Promise<{ user: { id: string; username: string; global_name?: string; avatar?: string | null }; nick?: string; avatar?: string | null }> {
  const res = await discordFetch(token, `/guilds/${seg(guildId)}/members/${seg(userId)}`)
  if (!res.ok) throw new Error(`getGuildMember failed: ${res.status}`)
  return res.json<any>()
}

/** CDN URL for a member's avatar (guild-specific first, then their global one),
 *  or null when they use a default avatar. `.png` renders animated ones static. */
function memberAvatarUrl(
  guildId: string,
  userId: string,
  member: { user?: { avatar?: string | null }; avatar?: string | null },
): string | null {
  if (member.avatar) {
    return `https://cdn.discordapp.com/guilds/${guildId}/users/${userId}/avatars/${member.avatar}.png?size=64`
  }
  if (member.user?.avatar) {
    return `https://cdn.discordapp.com/avatars/${userId}/${member.user.avatar}.png?size=64`
  }
  return null
}

const AVATAR_CACHE_TTL_SECONDS = 6 * 60 * 60

/** Resolve (and cache) a member's avatar URL. Cached for 6h via the Workers
 *  Cache API — the session polls frequently, so this keeps Discord calls to
 *  roughly one per user. A cached empty body means "resolved, but no custom
 *  avatar" (→ null). */
export async function getMemberAvatarUrl(
  token: string,
  guildId: string,
  userId: string,
): Promise<string | null> {
  const cacheKey = new Request(`https://cache.partybot.internal/avatar/${guildId}/${userId}`)
  const cache = await caches.open('avatars')
  const hit = await cache.match(cacheKey).catch(() => null)
  if (hit) return (await hit.text()) || null

  let url: string | null
  try {
    url = memberAvatarUrl(guildId, userId, await getGuildMember(token, guildId, userId))
  } catch {
    // Don't cache a failed lookup (e.g. still rate-limited) as "no avatar" for
    // 6h; return null so the client shows initials and the next poll retries.
    return null
  }
  await cache.put(cacheKey, new Response(url ?? '', {
    headers: { 'Cache-Control': `max-age=${AVATAR_CACHE_TTL_SECONDS}` },
  })).catch(() => {})
  return url
}

const NAME_CACHE_TTL_SECONDS = 6 * 60 * 60

/** Display name for a user as this guild shows it: nickname, then global
 *  name, then username; falls back to a global lookup for people who left.
 *  Cached for 6h so the dashboard's name lists don't hit Discord once per
 *  member on every page load. Null when unknown; failures aren't cached. */
export async function getMemberDisplayName(
  token: string,
  guildId: string,
  userId: string,
): Promise<string | null> {
  const cacheKey = new Request(`https://cache.partybot.internal/name/${guildId}/${userId}`)
  const cache = await caches.open('member-names')
  const hit = await cache.match(cacheKey).catch(() => null)
  if (hit) return (await hit.text()) || null

  let name: string | null = null
  let res: Response
  try {
    res = await discordFetch(token, `/guilds/${seg(guildId)}/members/${seg(userId)}`)
  } catch {
    return null
  }
  if (res.ok) {
    const member = await res.json<{ user?: { username: string; global_name?: string }; nick?: string }>()
    if (member.user) name = member.nick ?? member.user.global_name ?? member.user.username
  } else {
    await res.body?.cancel()
    // Only someone who left gets the global lookup. A 429 or outage would
    // just fail again there and double the calls against the rate limit.
    if (res.status !== 404) return null
    const user = await getUserById(token, userId).catch(() => null)
    if (user) name = user.global_name ?? user.username
  }
  if (name) {
    await cache.put(cacheKey, new Response(name, {
      headers: { 'Cache-Control': `max-age=${NAME_CACHE_TTL_SECONDS}` },
    })).catch(() => {})
  }
  return name
}

// Global user lookup — works even for someone who has left the guild, so we can
// still show a username instead of a bare ID. Returns null if the ID is unknown.
export async function getUserById(
  token: string,
  userId: string,
): Promise<{ id: string; username: string; global_name?: string } | null> {
  const res = await discordFetch(token, `/users/${seg(userId)}`)
  if (!res.ok) return null
  return res.json<any>()
}

export async function searchGuildMembers(
  token: string,
  guildId: string,
  query: string,
  limit = 10,
): Promise<Array<{ user: { id: string; username: string; global_name?: string }; nick?: string }>> {
  const res = await discordFetch(
    token,
    `/guilds/${seg(guildId)}/members/search?query=${encodeURIComponent(query)}&limit=${limit}`,
  )
  if (!res.ok) throw new Error(`searchGuildMembers failed: ${res.status}`)
  return res.json<any>()
}

const GUILDS_CACHE_TTL_SECONDS = 5 * 60

// Single page of up to 200 guilds — plenty for a bot at this scale. Every
// dashboard load asks for it and Discord limits this route tightly, so it's
// cached for five minutes; failures aren't cached.
export async function getBotGuilds(
  token: string,
): Promise<Array<{ id: string; name: string; icon: string | null }>> {
  const cacheKey = new Request('https://cache.partybot.internal/bot-guilds')
  const cache = await caches.open('bot-guilds')
  const hit = await cache.match(cacheKey).catch(() => null)
  if (hit) return hit.json<any>()

  const res = await discordFetch(token, '/users/@me/guilds')
  if (!res.ok) throw new Error(`getBotGuilds failed: ${res.status}`)
  const guilds = (await res.json<any[]>()).map(g => ({ id: String(g.id), name: String(g.name ?? ''), icon: g.icon ?? null }))
  await cache.put(cacheKey, Response.json(guilds, {
    headers: { 'Cache-Control': `max-age=${GUILDS_CACHE_TTL_SECONDS}` },
  })).catch(() => {})
  return guilds
}

export async function getGuildChannels(
  token: string,
  guildId: string,
): Promise<Array<{ id: string; name: string; type: number }>> {
  const res = await discordFetch(token, `/guilds/${seg(guildId)}/channels`)
  if (!res.ok) throw new Error(`getGuildChannels failed: ${res.status}`)
  return res.json<any>()
}

/** The voice channel a user is currently in, or null if not in voice. */
export async function getUserVoiceChannel(
  token: string,
  guildId: string,
  userId: string,
): Promise<string | null> {
  const res = await discordFetch(token, `/guilds/${seg(guildId)}/voice-states/${seg(userId)}`)
  if (res.status === 404) return null  // not connected to voice
  if (!res.ok) throw new Error(`getUserVoiceChannel failed: ${res.status}`)
  const state = await res.json<{ channel_id?: string | null }>()
  return state.channel_id ?? null
}
// ── Roles, for permission grants ────────────────────────────────────────────

export interface GuildRole {
  id: string
  name: string
  color: number
  position: number
  managed: boolean
  permissions: string
}

export interface GuildRoleInfo {
  ownerId: string
  roles: GuildRole[]
}

const ROLES_CACHE_TTL_SECONDS = 5 * 60
const MEMBER_ROLES_CACHE_TTL_SECONDS = 60

/**
 * The guild's owner and roles (including @everyone, whose ID is the guild's),
 * from one `GET /guilds/{id}`. Cached for five minutes; failures aren't cached.
 */
export async function getGuildRoleInfo(token: string, guildId: string): Promise<GuildRoleInfo> {
  const cacheKey = new Request(`https://cache.partybot.internal/roles/${guildId}`)
  const cache = await caches.open('guild-roles')
  const hit = await cache.match(cacheKey).catch(() => null)
  if (hit) return hit.json<GuildRoleInfo>()

  const res = await discordFetch(token, `/guilds/${seg(guildId)}`)
  if (!res.ok) throw new Error(`getGuild failed: ${res.status}`)
  const guild = await res.json<any>()
  const info: GuildRoleInfo = {
    ownerId: String(guild.owner_id ?? ''),
    roles: (Array.isArray(guild.roles) ? guild.roles : []).map((r: any) => ({
      id: String(r.id),
      name: String(r.name ?? ''),
      color: Number(r.color) || 0,
      position: Number(r.position) || 0,
      managed: r.managed === true,
      permissions: String(r.permissions ?? '0'),
    })),
  }
  await cache.put(cacheKey, Response.json(info, {
    headers: { 'Cache-Control': `max-age=${ROLES_CACHE_TTL_SECONDS}` },
  })).catch(() => {})
  return info
}

/**
 * A member's role IDs, cached for a minute: the desktop client polls, and a
 * role taken away should stop counting soon after. Null when they aren't in
 * the guild (or Discord can't say); failures aren't cached.
 */
export async function getMemberRoleIds(token: string, guildId: string, userId: string): Promise<string[] | null> {
  const cacheKey = new Request(`https://cache.partybot.internal/member-roles/${guildId}/${userId}`)
  const cache = await caches.open('member-roles')
  const hit = await cache.match(cacheKey).catch(() => null)
  if (hit) return hit.json<string[]>()

  const res = await discordFetch(token, `/guilds/${seg(guildId)}/members/${seg(userId)}`)
  if (!res.ok) {
    await res.body?.cancel()
    return null
  }
  const member = await res.json<{ roles?: unknown }>()
  const roles = Array.isArray(member.roles) ? member.roles.filter((r): r is string => typeof r === 'string') : []
  await cache.put(cacheKey, Response.json(roles, {
    headers: { 'Cache-Control': `max-age=${MEMBER_ROLES_CACHE_TTL_SECONDS}` },
  })).catch(() => {})
  return roles
}
