// Dashboard routes for people: profiles, IGNs, notes and member lookups.

import type { AppBindings } from '../../types'
import { trySyncEmbed } from '../../lib/party'
import * as parties from '../../store/parties'
import { IGN_MAX, getUserProfile, saveUserIgn } from '../../store/profiles'
import { getGuildSettings, isKnownGame } from '../../store/settings'
import * as history from '../../store/history'
import * as games from '../../store/games'
import * as notes from '../../store/notes'
import { getGuildMember, getMemberAvatarUrl, searchGuildMembers } from '../../lib/discord'
import { resolveNames } from '../../lib/names'
import { del, get, json, patch, post, type Route } from '../router'

export const userRoutes: Route[] = [
  get('/members', c => searchMembers(c.env, c.guildId, c.url.searchParams.get('q'))),
  get('/members/resolve', c => resolveMembers(c.env, c.guildId, c.url.searchParams.get('ids'))),
  get('/members/avatars', c => memberAvatars(c.env, c.guildId, c.url.searchParams.get('ids'))),
  get('/users/:id', c => getUser(c.env, c.guildId, c.params.id!, c.identity.superAdmin)),
  patch('/users/:id/profile', c => patchUserProfile(c.env, c.guildId, c.params.id!, c.body)),
  get('/users/:id/history', async c => json(await history.listSessionsForUser(c.env.DB, c.guildId, c.params.id!))),
  get('/users/:id/games', async c => json(await games.listGamesForUser(c.env.DB, c.guildId, c.params.id!))),
  get('/users/:id/notes', async c => json(await notes.listNotes(c.env.DB, c.guildId, c.params.id!))),
  post('/users/:id/notes', c => addNoteRoute(c.env, c.guildId, c.params.id!, c.body, c.email)),
  patch('/users/:id/notes/:note', c => updateNoteRoute(c.env, c.guildId, noteId(c.params.note!), c.body)),
  del('/users/:id/notes/:note', c => deleteNoteRoute(c.env, c.guildId, noteId(c.params.note!))),
]

/** A note ID from the path; anything but digits matches no note. */
function noteId(raw: string): number {
  return /^\d+$/.test(raw) ? Number(raw) : -1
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
 * Resolve a batch of user IDs to display names, for labels such as the audit
 * log's. Names the bot already recorded come from D1; the rest from Discord.
 */
async function resolveMembers(env: AppBindings, guildId: string, idsParam: string | null): Promise<Response> {
  const ids = [...new Set((idsParam ?? '').split(',').map(s => s.trim()).filter(Boolean))].slice(0, 100)
  return json(await resolveNames(env, guildId, ids))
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
