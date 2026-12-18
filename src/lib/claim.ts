import type { APIActionRowComponent, APIStringSelectComponent } from 'discord-api-types/v10'
import type { AppBindings, PartyData } from '../types'
import * as parties from '../store/parties'
import { canClaim, getGuildSettings } from '../store/settings'
import { getUserIgn } from '../store/profiles'
import { postMessage } from './discord'
import { isPartyHost, trySyncEmbed } from './party'
import { rulesAccess } from './rules'

// Claiming an unclaimed party, shared by the 🙋 Claim button and /party claim.
// Both answer privately with what `claimFromInteraction` returns.

export const HANDOFF_SELECT = 'party_handoff'

const MENTION_LIMIT = 50

export interface ClaimReply {
  content: string
  components?: APIActionRowComponent<APIStringSelectComponent>[]
}

/**
 * Run a claim for the user behind `interaction`. Checks the server's claim
 * policy, takes the party, refreshes the embed and announces the new host in
 * the party's channel. A host who can't take a full party is offered a picker
 * to hand it to one of its members instead.
 */
export async function claimFromInteraction(
  env: AppBindings, interaction: any, partyId: string,
  user: { userId: string; username: string; displayName: string },
): Promise<ClaimReply> {
  const guildId = interaction.guild_id as string
  const [party, settings] = await Promise.all([
    parties.getParty(env.DB, guildId, partyId),
    getGuildSettings(env.DB, guildId),
  ])
  if (!party) return { content: 'This party no longer exists.' }
  if (!parties.isUnclaimed(party)) {
    return { content: party.ownerId === user.userId ? "You're already hosting this party." : 'This party already has a host.' }
  }

  const host = await isPartyHost(env, interaction, guildId, user.userId)
  if (!canClaim(settings, party, user.userId, host)) {
    return {
      content: settings.claimPolicy === 'members'
        ? 'Only hosts and people in this party can claim it. Join it first.'
        : 'Only hosts can claim parties on this server.',
    }
  }

  const ign = await getUserIgn(env.DB, user.userId, party.game)
  const result = await parties.claimParty(env.DB, guildId, partyId, { ...user, ign }, rulesAccess(env))

  if (result.status === 'not_found') return { content: 'This party no longer exists.' }
  if (result.status === 'already_claimed') return { content: 'Someone else just claimed it.' }
  if (result.status === 'in_other_party') {
    const current = await parties.getUserPartyId(env.DB, guildId, user.userId)
    return { content: `You're in party \`${current ?? '?'}\`. Leave it first, then claim this one.` }
  }
  if (result.status === 'full') {
    const data = result.data ?? party
    if (host && data.members.length > 0) return handoffPicker(data)
    return { content: `**${data.name}** is full, so you can't claim it from outside. Someone already in it can.` }
  }

  await announceHost(env, result.data!, user.userId)
  return {
    content: result.joined
      ? `You joined **${result.data!.name}** and are now hosting it.`
      : `You're now hosting **${result.data!.name}**.`,
  }
}

/**
 * Hand an unclaimed party to one of its members (the hand-off picker's
 * submit). Hosts only, whatever the claim policy: it gives the party to
 * someone else.
 */
export async function handOffFromInteraction(
  env: AppBindings, interaction: any, partyId: string, actorId: string, toUserId: string,
): Promise<string> {
  const guildId = interaction.guild_id as string
  if (!(await isPartyHost(env, interaction, guildId, actorId))) {
    return 'Only hosts can hand a party to someone else.'
  }
  const party = await parties.getParty(env.DB, guildId, partyId)
  if (!party) return 'This party no longer exists.'
  if (!parties.isUnclaimed(party)) return 'This party already has a host.'

  const result = await parties.promoteOwner(env.DB, guildId, partyId, parties.UNCLAIMED, toUserId, rulesAccess(env))
  if (result.status === 'not_found') return 'This party no longer exists.'
  if (result.status === 'not_in') return "That person isn't in the party any more."
  if (result.data?.ownerId !== toUserId) return 'Someone else just claimed it.'

  await announceHost(env, result.data, toUserId)
  return `<@${toUserId}> is now hosting **${result.data.name}**.`
}

function handoffPicker(party: PartyData): ClaimReply {
  return {
    content: `**${party.name}** is full. Pick a member to host it:`,
    components: [{
      type: 1,
      components: [{
        type: 3,
        custom_id: `${HANDOFF_SELECT};${party.id}`,
        placeholder: 'Hand the party to…',
        min_values: 1,
        max_values: 1,
        options: party.members.slice(0, 25).map(m => ({
          label: m.displayName.slice(0, 100) || m.username.slice(0, 100) || m.userId,
          value: m.userId,
        })),
      }],
    }],
  }
}

/**
 * Refresh the embed and say who's hosting, under it in the party's channel.
 * People who joined an unclaimed party were waiting for exactly this, so the
 * members are pinged once. Best-effort: the claim has already happened.
 */
async function announceHost(env: AppBindings, party: PartyData, hostId: string): Promise<void> {
  await trySyncEmbed(env, party)
  if (!party.embedChannelId) return
  const others = party.members.map(m => m.userId).filter(id => id !== hostId).slice(0, MENTION_LIMIT)
  const joined = party.members.length
  try {
    await postMessage(env.DISCORD_BOT_TOKEN, party.embedChannelId, {
      content: `🙋 <@${hostId}> is now hosting **${party.name}** (${joined} joined).`
        + (others.length > 0 ? `\n${others.map(id => `<@${id}>`).join(' ')}` : ''),
      allowed_mentions: { users: [hostId, ...others] },
    })
  } catch (e) {
    console.warn(`claim announcement failed for party ${party.id} in guild ${party.guildId}:`, e)
  }
}
