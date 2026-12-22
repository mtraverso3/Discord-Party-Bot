import type { AppBindings } from '../types'
import * as parties from '../store/parties'
import { extractMemberInfo, repostPartyEmbed } from './party'
import { actorFromInteraction, can } from './permissions'

// Bumping a party from Discord, shared by /party bump and the Bump button.

/**
 * Repost the party's embed in `channelId` if the member behind `interaction`
 * may bump it. `ok` is false when they were refused; `message` is the private
 * reply, which the button leaves out when the bump went through.
 *
 * `fromMessageId` is the message a button was pressed on. If the party's embed
 * has moved on from it, someone bumped first and this press does nothing, so
 * a double press can't post twice.
 */
export async function bumpFromInteraction(
  env: AppBindings, interaction: any, partyId: string, channelId: string, fromMessageId?: string,
): Promise<{ ok: boolean; message: string }> {
  const guildId = interaction.guild_id as string
  const { userId } = extractMemberInfo(interaction)
  const party = await parties.getParty(env.DB, guildId, partyId)
  if (!party) return { ok: false, message: 'This party no longer exists.' }
  // The host, and anyone with the permission (admins always have it), in the
  // party or not. An unclaimed party has no host, so its own members may too.
  const inParty = [...party.members, ...party.queue].some(m => m.userId === userId)
  const mayBump = party.ownerId === userId || (parties.isUnclaimed(party) && inParty)
    || await can(env, guildId, actorFromInteraction(interaction), 'party.bump')
  if (!mayBump) {
    return { ok: false, message: "Only the party's host, or someone with the **Bump parties** permission, can bump the party." }
  }

  // A bump that lost the race to a simultaneous one posts nothing: the party
  // has already been moved to the bottom of the channel.
  if ((fromMessageId !== undefined && party.embedMessageId !== fromMessageId)
    || await repostPartyEmbed(env, party, channelId) === 'superseded') {
    return { ok: true, message: 'This party was already bumped. Its newest post is the current one.' }
  }
  return { ok: true, message: 'Party bumped.' }
}
