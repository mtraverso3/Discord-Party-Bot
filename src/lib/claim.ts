import type { APIActionRowComponent, APIStringSelectComponent } from 'discord-api-types/v10'
import type { AppBindings, PartyData } from '../types'
import * as parties from '../store/parties'
import { actorFromInteraction, can, needsPermission, permissionsFor } from './permissions'
import { getUserIgn } from '../store/profiles'
import { trySyncEmbed } from './party'
import { rulesAccess } from './rules'

// Claiming an unclaimed party, shared by the Claim button and /party claim.
// Both answer privately with what `claimFromInteraction` returns.

export const HANDOFF_SELECT = 'party_handoff'

export interface ClaimReply {
  content: string
  components?: APIActionRowComponent<APIStringSelectComponent>[]
}

/**
 * Run a claim for the user behind `interaction`. Checks the server's claim
 * policy, takes the party and edits its embed in place to show the new owner;
 * nothing new is posted in the channel. A host who can't take a full party is offered a picker
 * to hand it to one of its members instead.
 */
export async function claimFromInteraction(
  env: AppBindings, interaction: any, partyId: string,
  user: { userId: string; username: string; displayName: string },
): Promise<ClaimReply> {
  const guildId = interaction.guild_id as string
  const [party, perms] = await Promise.all([
    parties.getParty(env.DB, guildId, partyId),
    permissionsFor(env, guildId, actorFromInteraction(interaction)),
  ])
  if (!party) return { content: 'This party no longer exists.' }
  if (!parties.isUnclaimed(party)) {
    return { content: party.ownerId === user.userId ? "You're already hosting this party." : 'This party already has a host.' }
  }

  const isPartyMember = party.members.some(m => m.userId === user.userId) || party.queue.some(q => q.userId === user.userId)
  if (!(await perms.can('party.claim', { isPartyMember }))) {
    return {
      content: perms.state('party.claim').audience === 'members'
        ? 'Only people in this party can claim it. Join it first.'
        : needsPermission('party.claim'),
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
    if (data.members.length > 0 && await perms.can('party.host')) return handoffPicker(data)
    return { content: `**${data.name}** is full, so you can't claim it from outside. Someone already in it can.` }
  }

  await trySyncEmbed(env, result.data)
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
  if (!(await can(env, guildId, actorFromInteraction(interaction), 'party.host'))) {
    return needsPermission('party.host', 'pick the host for someone else')
  }
  const party = await parties.getParty(env.DB, guildId, partyId)
  if (!party) return 'This party no longer exists.'
  if (!parties.isUnclaimed(party)) return 'This party already has a host.'

  const result = await parties.promoteOwner(env.DB, guildId, partyId, parties.UNCLAIMED, toUserId, rulesAccess(env))
  if (result.status === 'not_found') return 'This party no longer exists.'
  if (result.status === 'not_in') return "That person isn't in the party any more."
  if (result.data?.ownerId !== toUserId) return 'Someone else just claimed it.'

  await trySyncEmbed(env, result.data)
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
