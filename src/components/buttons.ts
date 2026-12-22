import { RULES_EXEMPT_WARNING, exemptFromRules, rulesAccess, rulesErrorMessage } from '../lib/rules'
import type { ComponentContext } from 'discord-hono'
import type { AppEnv, PartyData } from '../types'
import { extractMemberInfo, trySyncEmbed } from '../lib/party'
import { checkFollowups } from '../lib/followup'
import * as parties from '../store/parties'
import { getUserIgn } from '../store/profiles'
import { HELP_PAGES, buildHelpComponents, buildHelpEmbed } from '../lib/embeds'
import { bumpFromInteraction } from '../lib/bump'
import { claimFromInteraction, handOffFromInteraction } from '../lib/claim'
import { log } from '../lib/telemetry'

// ── Help paging (help_page;<n>) ───────────────────────────────────────────────

export async function handleHelpPage(c: ComponentContext<AppEnv>) {
  const raw = parseInt(c.ref.custom_value ?? '', 10)
  const page = Math.min(Math.max(raw || 1, 1), HELP_PAGES)
  return c.update().res({
    embeds: [buildHelpEmbed(page)],
    components: buildHelpComponents(page),
  })
}

/**
 * Answer the click while the party message updates, so the person isn't kept
 * waiting on Discord twice. The update starts first and is always waited for,
 * even if the reply fails, or the Worker could stop before it finishes.
 */
async function replyWhileSyncing(
  c: ComponentContext<AppEnv>, party: PartyData | undefined, content: () => string | Promise<string>,
) {
  const synced = trySyncEmbed(c.env, party)
  try {
    return await c.followup({ content: await content(), flags: 64 })
  } finally {
    await synced
  }
}

// ── Join / Join Queue buttons (party_join;<id>, party_queue;<id>) ─────────────
// One handler: both buttons attempt a join, and the store decides member vs
// queue atomically based on capacity and closed state at insert time.

async function joinViaButton(c: ComponentContext<AppEnv>, fromQueueButton: boolean) {
  const partyId = c.ref.custom_value ?? ''
  const guildId = c.interaction.guild_id!
  const { userId, username, displayName } = extractMemberInfo(c.interaction)

  try {
    const currentParty = await parties.getUserPartyId(c.env.DB, guildId, userId)
    if (currentParty && currentParty !== partyId) {
      return c.followup({ content: `You're in party \`${currentParty}\`. Leave it first.`, flags: 64 })
    }

    const party = await parties.getParty(c.env.DB, guildId, partyId)
    if (!party) return c.followup({ content: 'This party no longer exists.', flags: 64 })

    const ign = await getUserIgn(c.env.DB, userId, party.game)
    const result = await parties.joinParty(c.env.DB, guildId, partyId, { userId, username, displayName, ign }, rulesAccess(c.env))

    if (result.status === 'not_found')      return c.followup({ content: 'This party no longer exists.', flags: 64 })
    if (result.status === 'in_other_party') return c.followup({ content: "You're already in another party. Leave it first.", flags: 64 })
    if (result.status === 'already_member') return c.followup({ content: "You're already in this party.", flags: 64 })
    if (result.status === 'already_queued') return c.followup({ content: "You're already in the queue for this party.", flags: 64 })

    const data = result.data!
    return await replyWhileSyncing(c, data, async () => {
      const warning = await exemptFromRules(c.env, guildId, userId, data.rulesRequired) ? RULES_EXEMPT_WARNING : ''
      if (result.status === 'joined') {
        return (fromQueueButton
          ? `You joined **${data.name}**.`
          : `You joined **${data.name}**!`) + warning
      }
      const pos = data.queue.findIndex(q => q.userId === userId) + 1
      return (fromQueueButton
        ? `You're in the queue for **${data.name}** at position ${pos}.`
        : `**${data.name}** is ${data.isClosed ? 'closed' : 'full'}. You're in the queue at position ${pos}.`) + warning
    })
  } catch (e) {
    log.error('party button error', { partyId, error: e })
    return c.followup({ content: rulesErrorMessage(e) ?? 'Something went wrong. Please try again.', flags: 64 })
  }
}

export async function handleJoinButton(c: ComponentContext<AppEnv>) {
  return c.flags('EPHEMERAL').resDefer(async (c) => joinViaButton(checkFollowups(c, 'join button'), false))
}

export async function handleQueueButton(c: ComponentContext<AppEnv>) {
  return c.flags('EPHEMERAL').resDefer(async (c) => joinViaButton(checkFollowups(c, 'queue button'), true))
}

// ── Retired away button (party_away;<partyId>) ───────────────────────────────
// Older party messages still carry it until their embed next syncs.

export async function handleAwayButton(c: ComponentContext<AppEnv>) {
  return c.flags('EPHEMERAL').resDefer(async (c) => {
    checkFollowups(c, 'away button')
    const party = await parties.getParty(c.env.DB, c.interaction.guild_id!, c.ref.custom_value ?? '')
    if (party) await trySyncEmbed(c.env, party)
    return c.followup({ content: 'This button has been removed.', flags: 64 })
  })
}

// ── Leave button (party_leave;<partyId>) ──────────────────────────────────────

export async function handleLeaveButton(c: ComponentContext<AppEnv>) {
  return c.flags('EPHEMERAL').resDefer(async (c) => {
    checkFollowups(c, 'leave button')
    const partyId = c.ref.custom_value ?? ''
    const guildId = c.interaction.guild_id!
    const { userId } = extractMemberInfo(c.interaction)

    try {
      const result = await parties.leaveParty(c.env.DB, guildId, partyId, userId, 'left', rulesAccess(c.env))

      if (result.status === 'not_found') return c.followup({ content: 'This party no longer exists.', flags: 64 })
      if (result.status === 'is_owner') {
        return c.followup({ content: "You're the party's host. Use `/party disband` to end it.", flags: 64 })
      }
      if (result.status === 'not_in') {
        return c.followup({ content: "You're not in this party.", flags: 64 })
      }

      return await replyWhileSyncing(c, result.data, () => result.status === 'left'
        ? `You left **${result.data!.name}**.`
        : `You left the queue for **${result.data!.name}**.`)
    } catch (e) {
      log.error('party button error', { partyId, error: e })
      return c.followup({ content: rulesErrorMessage(e) ?? 'Something went wrong. Please try again.', flags: 64 })
    }
  })
}

// ── Claim button (party_claim;<partyId>) ──────────────────────────────────────
// Only shown on unclaimed parties. Answers privately; a host who can't take a
// full party gets the hand-off picker below instead.

export async function handleClaimButton(c: ComponentContext<AppEnv>) {
  return c.flags('EPHEMERAL').resDefer(async (c) => {
    checkFollowups(c, 'claim button')
    const partyId = c.ref.custom_value ?? ''
    try {
      const reply = await claimFromInteraction(c.env, c.interaction, partyId, extractMemberInfo(c.interaction))
      return c.followup({ ...reply, flags: 64 })
    } catch (e) {
      log.error('party button error', { partyId, error: e })
      return c.followup({ content: rulesErrorMessage(e) ?? 'Something went wrong. Please try again.', flags: 64 })
    }
  })
}

// ── Bump button (party_bump;<partyId>) ────────────────────────────────────────
// For the host and anyone with the Bump parties permission, who don't have to
// be in the party. Members can bump an unclaimed one.

export async function handleBumpButton(c: ComponentContext<AppEnv>) {
  return c.flags('EPHEMERAL').resDefer(async (c) => {
    checkFollowups(c, 'bump button')
    const partyId = c.ref.custom_value ?? ''
    try {
      const content = await bumpFromInteraction(
        c.env, c.interaction, partyId, c.interaction.channel_id!, c.interaction.message!.id,
      )
      return c.followup({ content, flags: 64 })
    } catch (e) {
      log.error('party button error', { partyId, error: e })
      return c.followup({ content: 'Something went wrong. Please try again.', flags: 64 })
    }
  })
}

// ── Hand-off picker (party_handoff;<partyId>) ─────────────────────────────────

export async function handleHandoffSelect(c: ComponentContext<AppEnv>) {
  return c.flags('EPHEMERAL').resDefer(async (c) => {
    checkFollowups(c, 'handoff select')
    const partyId = c.ref.custom_value ?? ''
    const { userId } = extractMemberInfo(c.interaction)
    const picked = ((c.interaction.data as { values?: string[] } | undefined)?.values ?? [])[0]
    try {
      if (!picked) return c.followup({ content: 'Pick a member to hand the party to.', flags: 64 })
      const content = await handOffFromInteraction(c.env, c.interaction, partyId, userId, picked)
      return c.followup({ content, flags: 64, allowed_mentions: { parse: [] } })
    } catch (e) {
      log.error('party handoff error', { partyId, error: e })
      return c.followup({ content: rulesErrorMessage(e) ?? 'Something went wrong. Please try again.', flags: 64 })
    }
  })
}
