// Dashboard routes for live parties: list, create, edit, members and queue.

import { rulesAccess } from '../../lib/rules'
import type { AppBindings, DashboardActor } from '../../types'
import { repostPartyEmbed, tryMarkDisbanded, trySyncEmbed } from '../../lib/party'
import * as parties from '../../store/parties'
import { getIgnMap, getUserIgn } from '../../store/profiles'
import * as history from '../../store/history'
import * as games from '../../store/games'
import { getGuildMember, getUserVoiceChannel } from '../../lib/discord'
import { checkGuildChannels } from '../channels'
import { spawnParty } from '../../lib/spawn'
import { del, get, json, patch, post, type Route } from '../router'

export const partyRoutes: Route[] = [
  get('/parties', async c => json(await parties.listParties(c.env.DB, c.guildId))),
  post('/parties', c => createOne(c.env, c.guildId, c.body, c.identity.userId)),
  post('/clear', c => clearAllParties(c.env, c.guildId)),
  get('/parties/:id', c => getOne(c.env, c.guildId, c.params.id!)),
  patch('/parties/:id', c => patchOne(c.env, c.guildId, c.params.id!, c.actor, c.body)),
  del('/parties/:id', c => disbandOne(c.env, c.guildId, c.params.id!)),
  post('/parties/:id/close', c => closeOne(c.env, c.guildId, c.params.id!, c.actor)),
  post('/parties/:id/open', c => openOne(c.env, c.guildId, c.params.id!, c.actor)),
  post('/parties/:id/bump', c => bumpOne(c.env, c.guildId, c.params.id!, c.body)),
  get('/parties/:id/voice', c => voiceStatus(c.env, c.guildId, c.params.id!)),
  get('/parties/:id/games', c => partyGames(c.env, c.guildId, c.params.id!)),
  patch('/parties/:id/banlist', c => setBanlistRoute(c.env, c.guildId, c.params.id!, c.actor, c.body)),
  post('/parties/:id/members', c => addMember(c.env, c.guildId, c.params.id!, c.actor, c.body)),
  del('/parties/:id/members/:user', c => removeMemberRoute(c.env, c.guildId, c.params.id!, c.actor, c.params.user!)),
  post('/parties/:id/members/:user/approve', c => approveQueuedRoute(c.env, c.guildId, c.params.id!, c.actor, c.params.user!)),
  post('/parties/:id/members/:user/promote', c => promoteMemberRoute(c.env, c.guildId, c.params.id!, c.actor, c.params.user!)),
  post('/parties/:id/queue/:user/move', c => moveQueuedRoute(c.env, c.guildId, c.params.id!, c.actor, c.params.user!, c.body)),
  del('/parties/:id/queue/:user', c => denyQueuedRoute(c.env, c.guildId, c.params.id!, c.actor, c.params.user!)),
]

async function getOne(env: AppBindings, guildId: string, partyId: string): Promise<Response> {
  const party = await parties.getParty(env.DB, guildId, partyId)
  return party ? json(party) : json({ error: 'Party not found' }, 404)
}

async function patchOne(env: AppBindings, guildId: string, partyId: string, actor: DashboardActor, body: any): Promise<Response> {
  const party = await parties.getParty(env.DB, guildId, partyId)
  if (!party) return json({ error: 'Party not found' }, 404)
  const channel = await checkGuildChannels(env, guildId, [{ id: body.voiceChannelId, kind: 'voice' }])
  if (!channel.ok) return json({ error: channel.error }, channel.status)

  let ignMap: Record<string, string> | undefined
  if (body.game && party.game !== body.game) {
    const ids = [...party.members.map(m => m.userId), ...party.queue.map(q => q.userId)]
    ignMap = await getIgnMap(env.DB, ids, body.game)
  }

  const result = await parties.updateParty(env.DB, guildId, partyId, {
    actor,
    name: body.name,
    description: body.description,
    maxSize: body.maxSize,
    game: body.game,
    voiceChannelId: body.voiceChannelId,
    rulesRequired: body.rulesRequired,
    ignMap,
  }, rulesAccess(env))

  if (result.status === 'invalid') return json({ error: result.message }, 400)
  if (result.status !== 'updated') return json({ error: 'Party not found' }, 404)

  await trySyncEmbed(env, result.data)
  return json(result.data)
}

/** Dashboard wrapper over the shared spawnParty: same fields, JSON out. */
export async function spawnPartyRoute(env: AppBindings, guildId: string, body: any, createdBy?: string): Promise<Response> {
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

/** Games recorded for a live party's current session (empty if none). */
async function partyGames(env: AppBindings, guildId: string, partyId: string): Promise<Response> {
  const historyId = await history.activeSessionId(env.DB, guildId, partyId)
  if (historyId == null) return json({ historyId: null, games: [] })
  return json({ historyId, games: await games.listGamesForHistory(env.DB, historyId) })
}

async function moveQueuedRoute(
  env: AppBindings, guildId: string, partyId: string, actor: DashboardActor, userId: string, body: any,
): Promise<Response> {
  const direction = body.direction === 'up' ? 'up' : 'down'
  const result = await parties.moveQueued(env.DB, guildId, partyId, actor, userId, direction)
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

async function closeOne(env: AppBindings, guildId: string, partyId: string, actor: DashboardActor): Promise<Response> {
  const result = await parties.closeParty(env.DB, guildId, partyId, actor)
  if (result.status === 'not_found') return json({ error: 'Party not found' }, 404)
  if (result.status === 'already_closed') return json({ error: 'already closed' }, 400)
  if (result.status === 'unclaimed') return json({ error: "An unclaimed party can't be closed. Give it a host first." }, 400)
  await trySyncEmbed(env, result.data)
  return json(result.data)
}

async function openOne(env: AppBindings, guildId: string, partyId: string, actor: DashboardActor): Promise<Response> {
  const result = await parties.openParty(env.DB, guildId, partyId, actor, rulesAccess(env))
  if (result.status === 'not_found') return json({ error: 'Party not found' }, 404)
  if (result.status === 'already_open') return json({ error: 'already open' }, 400)
  await trySyncEmbed(env, result.data)
  return json(result.data)
}

async function setBanlistRoute(env: AppBindings, guildId: string, partyId: string, actor: DashboardActor, body: any): Promise<Response> {
  const result = await parties.setBanlist(env.DB, guildId, partyId, actor, (body.banlist ?? '').toString())
  if (result.status !== 'updated') return json({ error: 'Party not found' }, 404)
  await trySyncEmbed(env, result.data)
  return json(result.data)
}

async function addMember(env: AppBindings, guildId: string, partyId: string, actor: DashboardActor, body: any): Promise<Response> {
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
  const result = await parties.forceAdd(env.DB, guildId, partyId, actor, {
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

async function removeMemberRoute(env: AppBindings, guildId: string, partyId: string, actor: DashboardActor, userId: string): Promise<Response> {
  const result = await parties.removeMember(env.DB, guildId, partyId, actor, userId, rulesAccess(env))
  if (result.status === 'not_found') return json({ error: 'Party not found' }, 404)
  if (result.status === 'is_owner') return json({ error: "Can't remove the host. Make someone else the host first." }, 400)
  if (result.status === 'not_in')   return json({ error: 'Not in party' }, 404)
  await trySyncEmbed(env, result.data)
  return json(result.data)
}

async function approveQueuedRoute(env: AppBindings, guildId: string, partyId: string, actor: DashboardActor, userId: string): Promise<Response> {
  const result = await parties.approveQueued(env.DB, guildId, partyId, actor, userId, rulesAccess(env))
  if (result.status === 'not_found') return json({ error: 'Party not found' }, 404)
  if (result.status === 'not_queued') return json({ error: 'Not in queue' }, 404)
  if (result.status === 'full')       return json({ error: 'Party is full' }, 400)
  await trySyncEmbed(env, result.data)
  return json(result.data)
}

async function denyQueuedRoute(env: AppBindings, guildId: string, partyId: string, actor: DashboardActor, userId: string): Promise<Response> {
  const result = await parties.denyQueued(env.DB, guildId, partyId, actor, userId)
  if (result.status === 'not_found') return json({ error: 'Party not found' }, 404)
  if (result.status === 'not_queued') return json({ error: 'Not in queue' }, 404)
  await trySyncEmbed(env, result.data)
  return json(result.data)
}

async function promoteMemberRoute(env: AppBindings, guildId: string, partyId: string, actor: DashboardActor, userId: string): Promise<Response> {
  const result = await parties.promoteOwner(env.DB, guildId, partyId, actor, userId, rulesAccess(env))
  if (result.status === 'not_found') return json({ error: 'Party not found' }, 404)
  if (result.status === 'already_owner') return json({ error: 'Already the host' }, 400)
  if (result.status === 'not_in')        return json({ error: 'Not in party' }, 404)
  await trySyncEmbed(env, result.data)
  return json(result.data)
}
