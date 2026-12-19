import type { AppBindings, PartyData } from '../types'
import * as parties from '../store/parties'
import { getUserIgn } from '../store/profiles'
import { gameAllowed, getGuildSettings, isKnownGame } from '../store/settings'
import { getRulesGate } from '../store/rules'
import { getGuildMember } from './discord'
import { createPartyAndEmbed, trySyncEmbed } from './party'
import { checkGuildChannels } from '../admin/channels'

/** `{host}` in a template's party title becomes the host's name. */
export function expandHostName(title: string, hostName: string | undefined): string {
  if (hostName) return title.replace(/\{host\}/gi, hostName).trim()
  // Nobody to name: drop the placeholder and a trailing "'s" with it.
  return title.replace(/\{host\}(['’]s)?\s*/gi, '').trim()
}

/**
 * Creating a party on someone's behalf, shared by the dashboard (create and
 * "use template") and `/party host`. Validates the owner, channels, game and
 * cap, posts the party, and seeds the banlist if one is given.
 */
export interface SpawnInput {
  /** Post the party with no owner for someone to claim. */
  unclaimed?: boolean
  /** Owner's user ID; looked up in the guild unless `owner` is given. */
  ownerId?: string
  /** The owner as the caller already knows them (e.g. from the interaction). */
  owner?: { id: string; username: string; displayName: string }
  channelId?: string
  /** Skip checking `channelId` belongs to the guild: it's where the command ran. */
  channelTrusted?: boolean
  name?: string
  description?: string
  game?: string
  maxSize?: number
  voiceChannelId?: string
  banlist?: string
  rulesRequired?: boolean
}

export type SpawnResult =
  | { ok: true; party: PartyData }
  | { ok: false; error: string; status: number }

export async function spawnParty(
  env: AppBindings, guildId: string, input: SpawnInput, createdBy?: string,
): Promise<SpawnResult> {
  const fail = (error: string, status = 400): SpawnResult => ({ ok: false, error, status })

  const unclaimed = input.unclaimed === true
  const ownerId = unclaimed ? '' : (input.owner?.id ?? input.ownerId ?? '').toString().trim()
  const channelId = (input.channelId ?? '').toString().trim()
  if (!ownerId && !unclaimed) return fail('ownerId required (or unclaimed: true)')
  if (!channelId) return fail('channelId (text channel for the embed) required')
  const voiceChannelId = (input.voiceChannelId ?? '').toString() || undefined
  const channels = await checkGuildChannels(env, guildId, [
    { id: input.channelTrusted ? undefined : channelId, kind: 'text' },
    { id: voiceChannelId, kind: 'voice' },
  ])
  if (!channels.ok) return fail(channels.error, channels.status)

  const lookUpOwner = !unclaimed && !input.owner
  const [settings, partyCount, existingPartyId, member] = await Promise.all([
    getGuildSettings(env.DB, guildId),
    parties.countParties(env.DB, guildId),
    unclaimed ? null : parties.getUserPartyId(env.DB, guildId, ownerId),
    lookUpOwner ? getGuildMember(env.DISCORD_BOT_TOKEN, guildId, ownerId).catch(() => null) : null,
  ])

  if (partyCount >= settings.maxParties) return fail(`There are already ${settings.maxParties} active parties`)
  if (existingPartyId) return fail(`Owner is already in party ${existingPartyId}`)
  if (lookUpOwner && !member?.user) return fail('Owner is not in this guild', 404)

  const game = (input.game ?? 'Other').toString()
  if (!isKnownGame(settings, game)) return fail('Unknown game')
  if (!gameAllowed(settings, game)) return fail(`${game} is not enabled on this server`)

  const maxSize = input.maxSize != null ? Number(input.maxSize) : settings.defaultCap
  if (!Number.isInteger(maxSize) || maxSize < 2 || maxSize > 50) return fail('maxSize must be 2–50')

  const known = input.owner ?? (member?.user
    ? {
        id: ownerId,
        username: member.user.username,
        displayName: member.nick ?? member.user.global_name ?? member.user.username,
      }
    : null)
  const owner = !unclaimed && known ? { ...known, ign: await getUserIgn(env.DB, ownerId, game) } : null

  const result = await createPartyAndEmbed(env, {
    guildId,
    channelId,
    owner,
    createdBy: createdBy ?? undefined,
    name: expandHostName((input.name ?? '').toString(), owner?.displayName).slice(0, 100) || (owner ? `${owner.displayName}'s party` : `Open ${game} party`),
    description: (input.description ?? '').toString().slice(0, 1000),
    game,
    maxSize,
    voiceChannelId,
    // Same default the create form and /party create use, so they all agree.
    rulesRequired: input.rulesRequired != null
      ? !!input.rulesRequired
      : (await getRulesGate(env.DB, guildId))?.defaultRequired ?? false,
  })
  if (!result.ok) return fail(result.error)

  // Seed the banlist after creation: createPartyAndEmbed doesn't take one,
  // and the store assigns bans to the (currently just the owner) members.
  const banlist = (input.banlist ?? '').toString().trim()
  if (banlist) {
    const banned = await parties.setBanlist(env.DB, guildId, result.party.id, result.party.ownerId, banlist)
    if (banned.status === 'updated' && banned.data) {
      await trySyncEmbed(env, banned.data)
      return { ok: true, party: banned.data }
    }
  }
  return { ok: true, party: result.party }
}
