import { RULES_EXEMPT_WARNING, exemptFromRules, rulesAccess, rulesErrorMessage } from '../lib/rules'
import { beginQuiz, changeApproval, formatStatus, postRulesMessage, renderRulesPage } from './rules'
import { approveManually, getMember, getRulesConfig, getRulesGate, hasPublishedRules, memberHistory } from '../store/rules'
import { makeLabel, makeModal, makeTextInput, type AutocompleteContext, type CommandContext, type ModalContext } from 'discord-hono'
import type { AppBindings, AppEnv, PartyData } from '../types'
import {
  createPartyAndEmbed, extractMemberInfo, extractResolvedUser,
  repostPartyEmbed, tryMarkDisbanded, trySyncEmbed,
} from '../lib/party'
import * as parties from '../store/parties'
import { IGN_MAX, getIgnMap, getUserIgn, saveUserIgn } from '../store/profiles'
import { enabledGames, gameAllowed, getGuildSettings, guildGames } from '../store/settings'
import { actorFromInteraction, can } from '../lib/permissions'
import { resolveGameName } from '../lib/games'
import { generateLinkCode, writeLinkCode } from '../store/clientAuth'
import { generateAdminToken, isAdmin, writeAdminLinkToken } from '../store/adminAuth'
import { normalizeBaseUrl } from '../auth/session'
import { checkFollowups } from '../lib/followup'
import { buildHelpComponents, buildHelpEmbed, buildPartyEmbed } from '../lib/embeds'
import { buildCreateModalJSON, buildEditModalJSON, parseCreateModalValue, parseEditModalValue, readModalFields, type ModalFields } from '../lib/modal'
import { claimFromInteraction } from '../lib/claim'
import { hostParty, hostTemplateChoices } from './host'
import { log } from '../lib/telemetry'
import { describeRulesMember, partyRef, recordAudit, userRef, type AuditDescription } from '../lib/audit'
import * as history from '../store/history'

// ── Helpers ───────────────────────────────────────────────────────────────────

/** The display name Discord sent along for a user option, if any. */
function resolvedName(c: CommandContext<AppEnv>, userId: string): string | undefined {
  return extractResolvedUser(c.interaction, userId)?.displayName
}

/** Record an admin or moderator action taken in Discord in the audit log. */
async function auditDiscord(
  c: CommandContext<AppEnv>, guildId: string, command: string, described: AuditDescription,
): Promise<void> {
  const { userId, displayName } = extractMemberInfo(c.interaction)
  await recordAudit(c.env.DB, guildId, {
    ts: Date.now(), method: 'COMMAND', path: command, source: 'discord',
    actorId: userId, actorName: displayName, ...described,
  })
}

/**
 * The invoked subcommand and its options. `rules` is registered as a
 * subcommand *group*, so `/party rules post` arrives nested one level deeper;
 * it is flattened back to 'rules-post' — the names the switch below already
 * dispatches on, and distinct from the unrelated top-level 'approve'.
 */
function sub(c: CommandContext<AppEnv>): { name: string; opts: Record<string, any> } {
  const options = (c.interaction.data as any).options as any[]
  let subCmd = options?.[0]
  let prefix = ''
  if (subCmd?.type === 2) {
    prefix = `${subCmd.name}-`
    subCmd = subCmd.options?.[0]
  }
  const opts: Record<string, any> = {}
  for (const o of subCmd?.options ?? []) opts[o.name] = o.value
  return { name: subCmd ? prefix + subCmd.name : '', opts }
}

/** The optional `rules:` True/False on /party create and /party edit. */
function peekRulesOption(c: CommandContext<AppEnv>): boolean | undefined {
  const value = sub(c).opts['rules']
  return typeof value === 'boolean' ? value : undefined
}

// ── Main handler ──────────────────────────────────────────────────────────────

export async function handleParty(c: CommandContext<AppEnv>) {
  if (!c.interaction.guild_id) {
    return c.flags('EPHEMERAL').res({ content: 'PartyBot only works inside a server.', flags: 64 })
  }

  // Modal responses must be the immediate (non-deferred) reply.
  const peek = sub(c)
  if (peek.name === 'create')  return await openCreateModal(c)
  if (peek.name === 'edit')    return await openEditModal(c)
  if (peek.name === 'banlist') return await openBanlistModal(c)

  return c.flags('EPHEMERAL').resDefer(async (c) => {
    const { name, opts } = sub(c)
    checkFollowups(c, `party ${name}`)
    const guildId = c.interaction.guild_id!
    const channelId = c.interaction.channel_id!
    const { userId, username, displayName } = extractMemberInfo(c.interaction)

    try {
      switch (name) {
        case 'help':    return await help(c)
        case 'join':    return await join(c, guildId, userId, username, displayName, opts)
        case 'leave':   return await leave(c, guildId, userId)
        case 'info':    return await info(c, guildId, userId, opts)
        case 'list':    return await list(c, guildId)
        case 'host':    return await hostParty(c, guildId, opts['template'])
        case 'claim':   return await claim(c, guildId, userId, username, displayName, opts)
        case 'ign':     return await ign(c, guildId, userId, opts)
        case 'close':   return await closeParty(c, guildId, userId)
        case 'open':    return await openParty(c, guildId, userId)
        case 'adduser': return await addUser(c, guildId, userId, opts)
        case 'approve': return await approve(c, guildId, userId, opts)
        case 'deny':    return await deny(c, guildId, userId, opts)
        case 'remove':  return await removeUserFromParty(c, guildId, userId, opts)
        case 'promote': return await promote(c, guildId, userId, opts)
        case 'disband': return await disband(c, guildId, userId)
        case 'clear':   return await clearAll(c, guildId)
        case 'bump':    return await bump(c, guildId, channelId, userId)
        case 'rules-read':    return await rulesView(c, guildId, userId)
        case 'rules-quiz':    return await rulesQuiz(c, guildId, userId)
        case 'rules-status':  return await rulesStatus(c, guildId, userId)
        case 'rules-post':    return await rulesPost(c, guildId)
        case 'rules-approve': return await rulesApprove(c, guildId, opts)
        case 'rules-history': return await rulesHistory(c, guildId, opts)
        case 'rules-revoke':  return await rulesChange(c, guildId, opts, true)
        case 'rules-reset':   return await rulesChange(c, guildId, opts, false)
        case 'link':    return await link(c, guildId, userId)
        case 'admin':   return await adminLink(c, guildId, userId)
        default:        return await c.followup({ content: 'Unknown subcommand.', flags: 64 })
      }
    } catch (e) {
      log.error('party command error', { guildId, error: e })
      return c.followup({ content: rulesErrorMessage(e) ?? 'Something went wrong. Please try again.', flags: 64 })
    }
  })
}

// ── /party help ───────────────────────────────────────────────────────────────

async function help(c: CommandContext<AppEnv>) {
  return c.followup({
    embeds: [buildHelpEmbed(1)],
    components: buildHelpComponents(1),
    flags: 64,
  })
}

// ── /party create (modal) ─────────────────────────────────────────────────────

async function openCreateModal(c: CommandContext<AppEnv>) {
  const guildId = c.interaction.guild_id!
  const { userId, displayName } = extractMemberInfo(c.interaction)
  const unclaimed = sub(c).opts['unclaimed'] === true

  const [existingPartyId, partyCount, settings, host] = await Promise.all([
    parties.getUserPartyId(c.env.DB, guildId, userId),
    parties.countParties(c.env.DB, guildId),
    getGuildSettings(c.env.DB, guildId),
    unclaimed ? can(c.env, guildId, actorFromInteraction(c.interaction), 'party.host') : false,
  ])

  if (unclaimed && !host) {
    return c.flags('EPHEMERAL').res({ content: UNCLAIMED_HOSTS_ONLY, flags: 64 })
  }
  // Posting an unclaimed party doesn't put you in it, so you may be in another.
  if (existingPartyId && !unclaimed) {
    return c.flags('EPHEMERAL').res({ content: `You're already in party \`${existingPartyId}\`. Leave it or disband it first.`, flags: 64 })
  }
  if (partyCount >= settings.maxParties) {
    return c.flags('EPHEMERAL').res({ content: `There are already ${settings.maxParties} active parties. Wait for one to disband.`, flags: 64 })
  }

  const wantsRules = peekRulesOption(c)
  if (wantsRules) {
    const gate = await getRulesGate(c.env.DB, guildId)
    if (!gate?.enabled) {
      return c.flags('EPHEMERAL').res({
        content: "This server hasn't switched the rules check on. An admin turns it on in the dashboard, under **Rules & verification**.",
        flags: 64,
      })
    }
  }

  return c.resModal(buildCreateModalJSON(displayName, settings, wantsRules, unclaimed))
}

/**
 * Why an owner-only action was refused. On an unclaimed party the answer is
 * "claim it first", not "ask the owner" — there isn't one.
 */
function ownerOnly(party: PartyData | undefined, action: string): string {
  return party && parties.isUnclaimed(party)
    ? `This party has no host yet. Claim it first with the **Claim** button or \`/party claim\`, then you can ${action}.`
    : `Only the party owner can ${action}.`
}

const UNCLAIMED_HOSTS_ONLY = 'You need the **Host parties** permission on this server to post unclaimed parties.'

export async function handleCreateModal(c: ModalContext<AppEnv>) {
  return c.flags('EPHEMERAL').resDefer(async (c) => {
    checkFollowups(c, 'create modal')
    await createFromModal(c.env, c.interaction, c.ref.custom_value, readModalFields(c.var), content => c.followup({ content }))
  })
}

async function createFromModal(
  env: AppBindings,
  interaction: ModalContext<AppEnv>['interaction'],
  customValue: string | undefined,
  fields: ModalFields,
  reply: (content: string) => Promise<unknown>,
) {
  try {
    const guildId = interaction.guild_id!
    const channelId = interaction.channel_id!
    const { userId, username, displayName } = extractMemberInfo(interaction)
    const { rulesRequired: requested, unclaimed } = parseCreateModalValue(customValue)

    const maxSize = Number(fields.capacity)
    if (!Number.isInteger(maxSize) || maxSize < 2 || maxSize > 50) {
      return reply('Player cap must be a whole number between 2 and 50.')
    }
    if (!fields.voiceChannelId) return reply('Please pick a voice channel.')

    // Re-check eligibility — state may have changed while the modal was open.
    // (The store re-enforces "one party per owner" atomically at insert time.)
    const [existingPartyId, partyCount, settings, host] = await Promise.all([
      parties.getUserPartyId(env.DB, guildId, userId),
      parties.countParties(env.DB, guildId),
      getGuildSettings(env.DB, guildId),
      unclaimed ? can(env, guildId, actorFromInteraction(interaction), 'party.host') : false,
    ])
    if (unclaimed && !host) return reply(UNCLAIMED_HOSTS_ONLY)
    if (existingPartyId && !unclaimed) return reply(`You're already in party \`${existingPartyId}\`. Leave it or disband it first.`)
    if (partyCount >= settings.maxParties) return reply(`There are already ${settings.maxParties} active parties. Wait for one to disband.`)

    const game = fields.game || 'Other'
    if (!gameAllowed(settings, game)) return reply(`**${game}** is not enabled on this server.`)
    const name = fields.name.trim() || (unclaimed ? `Open ${game} party` : `${displayName}'s party`)

    const result = await createPartyAndEmbed(env, {
      guildId,
      channelId,
      owner: unclaimed ? null : { id: userId, username, displayName, ign: await getUserIgn(env.DB, userId, game) },
      createdBy: userId,
      name,
      description: fields.description,
      game,
      maxSize,
      voiceChannelId: fields.voiceChannelId,
      rulesRequired: requested ?? (await getRulesGate(env.DB, guildId))?.defaultRequired ?? false,
    })
    if (!result.ok) return reply(result.error)

    const gated = result.party.rulesRequired ? ' Members must pass the rules check to join.' : ''
    if (unclaimed) {
      return reply(`Posted **${result.party.name}** unclaimed (ID: \`${result.party.id}\`). People can join now; whoever claims it runs it.${gated}`)
    }
    const warning = await exemptFromRules(env, guildId, userId, result.party.rulesRequired) ? RULES_EXEMPT_WARNING : ''
    return reply(`Party **${result.party.name}** created! (ID: \`${result.party.id}\`)${gated}` + warning)
  } catch (e) {
    log.error('create modal error', { guildId: interaction.guild_id, error: e })
    return reply(rulesErrorMessage(e) ?? 'Something went wrong.')
  }
}

// ── /party join ───────────────────────────────────────────────────────────────

async function join(
  c: CommandContext<AppEnv>,
  guildId: string,
  userId: string,
  username: string,
  displayName: string,
  opts: Record<string, any>,
) {
  const [currentPartyId, targetId] = await Promise.all([
    parties.getUserPartyId(c.env.DB, guildId, userId),
    parties.findPartyId(c.env.DB, guildId, (opts['party'] as string) ?? ''),
  ])

  if (currentPartyId) {
    return c.followup({ content: `You're already in party \`${currentPartyId}\`. Leave it first.`, flags: 64 })
  }
  if (!targetId) {
    return c.followup({ content: 'Party not found. Use `/party list` to see active parties.', flags: 64 })
  }

  const target = await parties.getParty(c.env.DB, guildId, targetId)
  if (!target) return c.followup({ content: 'Party not found. Use `/party list` to see active parties.', flags: 64 })

  const ign = await getUserIgn(c.env.DB, userId, target.game)
  const result = await parties.joinParty(c.env.DB, guildId, targetId, { userId, username, displayName, ign }, rulesAccess(c.env))

  if (result.status === 'not_found')      return c.followup({ content: 'Party not found.', flags: 64 })
  if (result.status === 'in_other_party') return c.followup({ content: "You're already in another party. Leave it first.", flags: 64 })
  if (result.status === 'already_member') return c.followup({ content: "You're already in that party.", flags: 64 })
  if (result.status === 'already_queued') return c.followup({ content: "You're already queued for that party.", flags: 64 })

  await trySyncEmbed(c.env, result.data)

  const msg = result.status === 'joined'
    ? `You joined **${result.data!.name}**!`
    : `**${result.data!.name}** is ${result.data!.isClosed ? 'closed' : 'full'} — you're in the queue at position ${result.data!.queue.length}.`
  const warning = await exemptFromRules(c.env, guildId, userId, result.data!.rulesRequired) ? RULES_EXEMPT_WARNING : ''

  return c.followup({ content: msg + warning, flags: 64 })
}

// ── /party leave ──────────────────────────────────────────────────────────────

async function leave(c: CommandContext<AppEnv>, guildId: string, userId: string) {
  const partyId = await parties.getUserPartyId(c.env.DB, guildId, userId)
  if (!partyId) return c.followup({ content: "You're not in a party.", flags: 64 })

  const result = await parties.leaveParty(c.env.DB, guildId, partyId, userId, 'left', rulesAccess(c.env))

  if (result.status === 'is_owner') {
    return c.followup({ content: "You're the party owner — use `/party disband` to end it.", flags: 64 })
  }
  if (result.status === 'not_in' || result.status === 'not_found') {
    return c.followup({ content: "You're not in that party.", flags: 64 })
  }

  await trySyncEmbed(c.env, result.data)

  const msg = result.status === 'left'
    ? `You left **${result.data!.name}**.`
    : `You left the queue for **${result.data!.name}**.`
  return c.followup({ content: msg, flags: 64 })
}

// ── /party info ───────────────────────────────────────────────────────────────

async function info(c: CommandContext<AppEnv>, guildId: string, userId: string, opts: Record<string, any>) {
  let partyId = opts['party'] as string | undefined
  if (!partyId) {
    const current = await parties.getUserPartyId(c.env.DB, guildId, userId)
    if (!current) return c.followup({ content: "You're not in a party. Use `/party list` to browse, or pass a party name/ID.", flags: 64 })
    partyId = current
  } else {
    const resolved = await parties.findPartyId(c.env.DB, guildId, partyId)
    if (!resolved) return c.followup({ content: 'Party not found. Use `/party list` to see active parties.', flags: 64 })
    partyId = resolved
  }

  const party = await parties.getParty(c.env.DB, guildId, partyId)
  if (!party) return c.followup({ content: 'Party not found.', flags: 64 })

  return c.followup({ embeds: [buildPartyEmbed(party)], flags: 64 })
}

// ── /party list ───────────────────────────────────────────────────────────────

const EMBED_DESCRIPTION_MAX = 4096

/** Lines joined up to `max` characters, with "…and N more" for the rest. */
function joinWithin(lines: string[], max: number): string {
  let out = ''
  for (let i = 0; i < lines.length; i++) {
    const next = (out ? out + '\n' : '') + lines[i]
    const reserve = i < lines.length - 1 ? `\n…and ${lines.length - i - 1} more`.length : 0
    if (next.length + reserve > max) return (out ? out + '\n' : '') + `…and ${lines.length - i} more`
    out = next
  }
  return out
}

async function list(c: CommandContext<AppEnv>, guildId: string) {
  const all = await parties.listParties(c.env.DB, guildId)
  if (all.length === 0) {
    return c.followup({ content: 'No active parties. Create one with `/party create`!', flags: 64 })
  }

  const lines = all.map(party => {
    const status = party.isClosed ? '🔒' : party.members.length >= party.maxSize ? '🟡' : '🟢'
    const queueNote = party.queue.length > 0 ? ` *(${party.queue.length} queued)*` : ''
    const hostNote = parties.isUnclaimed(party) ? ' · *unclaimed*' : ''
    return `${status} **${party.name}** \`${party.id}\` — ${party.game} — ${party.members.length}/${party.maxSize}${queueNote}${hostNote}`
  })

  return c.followup({
    embeds: [{
      title: 'Active Parties',
      description: joinWithin(lines, EMBED_DESCRIPTION_MAX),
      color: 0x5865f2,
      footer: { text: 'Use /party join <name or ID> to join · 🟢 open · 🟡 full · 🔒 closed' },
    }],
    flags: 64,
  })
}

// ── /party claim ──────────────────────────────────────────────────────────────

/**
 * Claim an unclaimed party: the one named, else the one you're in, else the
 * only unclaimed party on the server. Same flow as the Claim button.
 */
async function claim(
  c: CommandContext<AppEnv>, guildId: string, userId: string, username: string, displayName: string,
  opts: Record<string, any>,
) {
  let partyId: string | null
  const named = (opts['party'] as string | undefined)?.trim()
  if (named) {
    partyId = await parties.findPartyId(c.env.DB, guildId, named)
    if (!partyId) return c.followup({ content: 'Party not found. Use `/party list` to see active parties.', flags: 64 })
  } else {
    const current = await parties.getUserPartyId(c.env.DB, guildId, userId)
    const currentParty = current ? await parties.getParty(c.env.DB, guildId, current) : null
    if (currentParty && parties.isUnclaimed(currentParty)) {
      partyId = currentParty.id
    } else {
      const open = (await parties.listParties(c.env.DB, guildId)).filter(parties.isUnclaimed)
      if (open.length === 0) return c.followup({ content: 'There are no unclaimed parties right now.', flags: 64 })
      if (open.length > 1) {
        return c.followup({
          content: `There are ${open.length} unclaimed parties. Pick one: ${open.slice(0, 10).map(p => `**${p.name}** \`${p.id}\``).join(', ')}.`,
          flags: 64,
        })
      }
      partyId = open[0]!.id
    }
  }

  const reply = await claimFromInteraction(c.env, c.interaction, partyId, { userId, username, displayName })
  return c.followup({ ...reply, flags: 64 })
}

// ── /party ign ────────────────────────────────────────────────────────────────

async function ign(c: CommandContext<AppEnv>, guildId: string, userId: string, opts: Record<string, any>) {
  // The game option is free text with autocomplete, so match it back to one of
  // this server's games rather than trusting it.
  const settings = await getGuildSettings(c.env.DB, guildId)
  const game = resolveGameName(settings, ((opts['game'] as string) ?? ''))
  if (!game) {
    return c.followup({
      content: `That's not a game on this server. Pick one of: ${guildGames(settings).map(g => `**${g}**`).join(', ')}.`,
      flags: 64,
    })
  }
  const ignValue = ((opts['name'] as string) ?? '').trim().slice(0, IGN_MAX).trim()

  const [membership] = await Promise.all([
    parties.getUserMembership(c.env.DB, guildId, userId),
    saveUserIgn(c.env.DB, userId, game, ignValue),
  ])

  if (membership) {
    const party = await parties.getParty(c.env.DB, guildId, membership.partyId)
    if (party && party.game === game) {
      const result = await parties.setMemberIgn(c.env.DB, guildId, membership.partyId, userId, ignValue)
      if (result.status === 'updated') await trySyncEmbed(c.env, result.data)
    }
  }

  return c.followup({ content: `IGN for **${game}** set to **${ignValue}**.`, flags: 64 })
}

/**
 * Autocomplete for `/party ign game:` — the guild's enabled games, filtered by
 * what's typed so far. Returns the raw interaction response (type 8).
 */
export async function handlePartyAutocomplete(c: AutocompleteContext<AppEnv>) {
  const guildId = c.interaction.guild_id
  const focused = c.focused
  let choices: { name: string; value: string }[] = []
  if (guildId && c.sub.string === 'ign' && focused?.name === 'game') {
    const typed = String(focused.value ?? '').trim().toLowerCase()
    const games = enabledGames(await getGuildSettings(c.env.DB, guildId))
    choices = games
      .filter(g => g.toLowerCase().includes(typed))
      .slice(0, 25)
      .map(g => ({ name: g, value: g }))
  } else if (guildId && c.sub.string === 'host' && focused?.name === 'template') {
    choices = await hostTemplateChoices(c, guildId, String(focused.value ?? ''))
  } else if (guildId && c.sub.string === 'claim' && focused?.name === 'party') {
    const typed = String(focused.value ?? '').trim().toLowerCase()
    choices = (await parties.listParties(c.env.DB, guildId))
      .filter(p => parties.isUnclaimed(p) && (p.name.toLowerCase().includes(typed) || p.id.toLowerCase().includes(typed)))
      .slice(0, 25)
      .map(p => ({ name: `${p.name} (${p.members.length}/${p.maxSize})`.slice(0, 100), value: p.id }))
  }
  return c.resAutocomplete(choices)
}

// ── /party edit (modal) ───────────────────────────────────────────────────────

async function openEditModal(c: CommandContext<AppEnv>) {
  const guildId = c.interaction.guild_id!
  const { userId } = extractMemberInfo(c.interaction)

  const partyId = await parties.getUserPartyId(c.env.DB, guildId, userId)
  if (!partyId) {
    return c.flags('EPHEMERAL').res({ content: "You're not in a party.", flags: 64 })
  }

  const [party, settings] = await Promise.all([
    parties.getParty(c.env.DB, guildId, partyId),
    getGuildSettings(c.env.DB, guildId),
  ])
  if (!party) return c.flags('EPHEMERAL').res({ content: 'Party not found.', flags: 64 })
  if (party.ownerId !== userId) {
    return c.flags('EPHEMERAL').res({ content: ownerOnly(party, 'edit the party'), flags: 64 })
  }

  const rulesChange = peekRulesOption(c)
  if (rulesChange) {
    const gate = await getRulesGate(c.env.DB, guildId)
    if (!gate?.enabled) {
      return c.flags('EPHEMERAL').res({
        content: "This server hasn't switched the rules check on. An admin turns it on in the dashboard, under **Rules & verification**.",
        flags: 64,
      })
    }
  }

  return c.resModal(buildEditModalJSON(party, settings, rulesChange))
}

export async function handleEditModal(c: ModalContext<AppEnv>) {
  return c.flags('EPHEMERAL').resDefer(async (c) => {
    checkFollowups(c, 'edit modal')
    await editFromModal(c.env, c.interaction, c.ref.custom_value, readModalFields(c.var), content => c.followup({ content }))
  })
}

async function editFromModal(
  env: AppBindings,
  interaction: ModalContext<AppEnv>['interaction'],
  customValue: string | undefined,
  fields: ModalFields,
  reply: (content: string) => Promise<unknown>,
) {
  try {
    const { partyId, rulesRequired } = parseEditModalValue(customValue)
    const guildId = interaction.guild_id!
    const { userId } = extractMemberInfo(interaction)

    // If the game changed, fetch every member's & queued user's IGN for the
    // new game so they refresh in the same write.
    const current = await parties.getParty(env.DB, guildId, partyId)
    if (!current) return reply('Party not found.')

    let ignMap: Record<string, string> | undefined
    if (fields.game && current.game !== fields.game) {
      const settings = await getGuildSettings(env.DB, guildId)
      if (!gameAllowed(settings, fields.game)) return reply(`**${fields.game}** is not enabled on this server.`)
      const ids = [...current.members.map(m => m.userId), ...current.queue.map(q => q.userId)]
      ignMap = await getIgnMap(env.DB, ids, fields.game)
    }

    const result = await parties.updateParty(env.DB, guildId, partyId, {
      requesterId: userId,
      name: fields.name,
      description: fields.description,
      maxSize: Number(fields.capacity),
      game: fields.game,
      voiceChannelId: fields.voiceChannelId || undefined,
      rulesRequired,
      ignMap,
    }, rulesAccess(env))

    if (result.status === 'not_found')    return reply('Party not found.')
    if (result.status === 'unauthorized') return reply(ownerOnly(result.data, 'edit the party'))
    if (result.status === 'invalid')      return reply(result.message ?? 'Invalid input.')

    await trySyncEmbed(env, result.data)

    const promotedNote = result.promoted.length > 0
      ? ` ${result.promoted.length} player(s) auto-promoted from queue.`
      : ''
    return reply(`Party updated.${promotedNote}`)
  } catch (e) {
    log.error('edit modal error', { guildId: interaction.guild_id, error: e })
    return reply(rulesErrorMessage(e) ?? 'Something went wrong.')
  }
}

// ── /party close ──────────────────────────────────────────────────────────────

async function closeParty(c: CommandContext<AppEnv>, guildId: string, userId: string) {
  const partyId = await parties.getUserPartyId(c.env.DB, guildId, userId)
  if (!partyId) return c.followup({ content: "You're not in a party.", flags: 64 })

  const result = await parties.closeParty(c.env.DB, guildId, partyId, userId)

  if (result.status === 'not_found')      return c.followup({ content: 'Party not found.', flags: 64 })
  if (result.status === 'unauthorized')   return c.followup({ content: ownerOnly(result.data, 'close the party'), flags: 64 })
  if (result.status === 'unclaimed')      return c.followup({ content: "An unclaimed party can't be closed: nobody could approve its queue.", flags: 64 })
  if (result.status === 'already_closed') return c.followup({ content: 'The party is already closed.', flags: 64 })

  await trySyncEmbed(c.env, result.data)
  return c.followup({ content: 'Party closed. New joiners will be added to the queue.', flags: 64 })
}

// ── /party open ───────────────────────────────────────────────────────────────

async function openParty(c: CommandContext<AppEnv>, guildId: string, userId: string) {
  const partyId = await parties.getUserPartyId(c.env.DB, guildId, userId)
  if (!partyId) return c.followup({ content: "You're not in a party.", flags: 64 })

  const result = await parties.openParty(c.env.DB, guildId, partyId, userId, rulesAccess(c.env))

  if (result.status === 'not_found')    return c.followup({ content: 'Party not found.', flags: 64 })
  if (result.status === 'unauthorized') return c.followup({ content: ownerOnly(result.data, 'open the party'), flags: 64 })
  if (result.status === 'already_open') return c.followup({ content: 'The party is already open.', flags: 64 })

  await trySyncEmbed(c.env, result.data)

  const promotedNote = result.promoted.length > 0
    ? ` ${result.promoted.length} player(s) auto-promoted from queue.`
    : ''
  return c.followup({ content: `Party opened!${promotedNote}`, flags: 64 })
}

// ── /party adduser ────────────────────────────────────────────────────────────

async function addUser(c: CommandContext<AppEnv>, guildId: string, requesterId: string, opts: Record<string, any>) {
  const partyId = await parties.getUserPartyId(c.env.DB, guildId, requesterId)
  if (!partyId) return c.followup({ content: "You're not in a party.", flags: 64 })

  const targetId = opts['user'] as string
  if (targetId === requesterId) return c.followup({ content: "You're already in the party.", flags: 64 })

  const resolved = extractResolvedUser(c.interaction, targetId)
  if (!resolved) return c.followup({ content: "Couldn't resolve that user.", flags: 64 })

  const [targetParty, party] = await Promise.all([
    parties.getUserPartyId(c.env.DB, guildId, targetId),
    parties.getParty(c.env.DB, guildId, partyId),
  ])
  if (!party) return c.followup({ content: 'Party not found.', flags: 64 })

  if (targetParty && targetParty !== partyId) {
    return c.followup({ content: `<@${targetId}> is already in party \`${targetParty}\`.`, flags: 64 })
  }

  const ign = await getUserIgn(c.env.DB, targetId, party.game)
  const result = await parties.forceAdd(c.env.DB, guildId, partyId, requesterId, {
    userId: targetId, username: resolved.username, displayName: resolved.displayName, ign,
  }, rulesAccess(c.env))

  if (result.status === 'not_found')      return c.followup({ content: 'Party not found.', flags: 64 })
  if (result.status === 'unauthorized')   return c.followup({ content: ownerOnly(result.data, 'add members directly'), flags: 64 })
  if (result.status === 'already_member') return c.followup({ content: `<@${targetId}> is already in the party.`, flags: 64 })
  if (result.status === 'in_other_party') return c.followup({ content: `<@${targetId}> is already in another party.`, flags: 64 })
  if (result.status === 'full')           return c.followup({ content: 'The party is full. Raise the cap or remove someone first.', flags: 64 })

  await trySyncEmbed(c.env, result.data)

  const warning = await exemptFromRules(c.env, guildId, targetId, result.data!.rulesRequired)
    ? `

⚠️ <@${targetId}> hasn't passed the rules check — added because they're an admin.`
    : ''

  return c.followup({ content: `<@${targetId}> added to the party.` + warning, flags: 64 })
}

// ── /party approve ────────────────────────────────────────────────────────────

async function approve(c: CommandContext<AppEnv>, guildId: string, requesterId: string, opts: Record<string, any>) {
  const partyId = await parties.getUserPartyId(c.env.DB, guildId, requesterId)
  if (!partyId) return c.followup({ content: "You're not in a party.", flags: 64 })

  const targetId = opts['user'] as string
  const result = await parties.approveQueued(c.env.DB, guildId, partyId, requesterId, targetId, rulesAccess(c.env))

  if (result.status === 'not_found')    return c.followup({ content: 'Party not found.', flags: 64 })
  if (result.status === 'unauthorized') return c.followup({ content: ownerOnly(result.data, 'approve members'), flags: 64 })
  if (result.status === 'not_queued')   return c.followup({ content: 'That user is not in the queue.', flags: 64 })
  if (result.status === 'full')         return c.followup({ content: "The party is full.", flags: 64 })

  await trySyncEmbed(c.env, result.data)

  return c.followup({ content: `<@${targetId}> approved into the party.`, flags: 64 })
}

// ── /party deny ───────────────────────────────────────────────────────────────

async function deny(c: CommandContext<AppEnv>, guildId: string, requesterId: string, opts: Record<string, any>) {
  const partyId = await parties.getUserPartyId(c.env.DB, guildId, requesterId)
  if (!partyId) return c.followup({ content: "You're not in a party.", flags: 64 })

  const targetId = opts['user'] as string
  const result = await parties.denyQueued(c.env.DB, guildId, partyId, requesterId, targetId)

  if (result.status === 'not_found')    return c.followup({ content: 'Party not found.', flags: 64 })
  if (result.status === 'unauthorized') return c.followup({ content: ownerOnly(result.data, 'deny members'), flags: 64 })
  if (result.status === 'not_queued')   return c.followup({ content: 'That user is not in the queue.', flags: 64 })

  await trySyncEmbed(c.env, result.data)

  return c.followup({ content: `<@${targetId}> removed from the queue.`, flags: 64 })
}

// ── /party remove ───────────────────────────────────────────────────────────────

async function removeUserFromParty(c: CommandContext<AppEnv>, guildId: string, requesterId: string, opts: Record<string, any>) {
  const partyId = await parties.getUserPartyId(c.env.DB, guildId, requesterId)
  if (!partyId) return c.followup({ content: "You're not in a party.", flags: 64 })

  const targetId = opts['user'] as string
  const result = await parties.removeMember(c.env.DB, guildId, partyId, requesterId, targetId, rulesAccess(c.env))

  if (result.status === 'not_found')    return c.followup({ content: 'Party not found.', flags: 64 })
  if (result.status === 'unauthorized') return c.followup({ content: ownerOnly(result.data, 'remove members'), flags: 64 })
  if (result.status === 'is_owner')     return c.followup({ content: "You can't remove yourself. Use `/party disband` to end the party.", flags: 64 })
  if (result.status === 'not_in')       return c.followup({ content: 'That user is not in the party.', flags: 64 })

  await trySyncEmbed(c.env, result.data)
  return c.followup({ content: `<@${targetId}> removed from the party.${result.promoted ? ` <@${result.promoted}> promoted from queue.` : ''}`, flags: 64 })
}

// ── /party promote ────────────────────────────────────────────────────────────

async function promote(c: CommandContext<AppEnv>, guildId: string, requesterId: string, opts: Record<string, any>) {
  const partyId = await parties.getUserPartyId(c.env.DB, guildId, requesterId)
  if (!partyId) return c.followup({ content: "You're not in a party.", flags: 64 })

  const targetId = opts['user'] as string
  const result = await parties.promoteOwner(c.env.DB, guildId, partyId, requesterId, targetId, rulesAccess(c.env))

  if (result.status === 'not_found')     return c.followup({ content: 'Party not found.', flags: 64 })
  if (result.status === 'unauthorized')  return c.followup({ content: ownerOnly(result.data, 'transfer ownership'), flags: 64 })
  if (result.status === 'already_owner') return c.followup({ content: "You're already the owner.", flags: 64 })
  if (result.status === 'not_in')        return c.followup({ content: 'That user is not in the party.', flags: 64 })

  await trySyncEmbed(c.env, result.data)

  return c.followup({ content: `Ownership transferred to <@${targetId}>.`, flags: 64 })
}

// ── /party bump ───────────────────────────────────────────────────────────────

async function bump(c: CommandContext<AppEnv>, guildId: string, channelId: string, userId: string) {
  const partyId = await parties.getUserPartyId(c.env.DB, guildId, userId)
  if (!partyId) return c.followup({ content: "You're not in a party.", flags: 64 })

  const party = await parties.getParty(c.env.DB, guildId, partyId)
  if (!party) return c.followup({ content: 'Party not found.', flags: 64 })
  // The owner can always bump; an unclaimed party has nobody to, so any
  // member may (we only get here for a party the user is in).
  const mayBump = party.ownerId === userId || parties.isUnclaimed(party)
    || await can(c.env, guildId, actorFromInteraction(c.interaction), 'party.bump')
  if (!mayBump) {
    return c.followup({ content: 'Only the party owner, or someone with the **Bump parties** permission, can bump the party.', flags: 64 })
  }

  // A bump that lost the race to a simultaneous one posted nothing — the
  // party has already been moved to the bottom of the channel.
  if (await repostPartyEmbed(c.env, party, channelId) === 'superseded') {
    return c.followup({ content: 'Someone bumped this party at the same time — their message is the live one.', flags: 64 })
  }

  return c.followup({ content: 'Party bumped!', flags: 64 })
}

// ── /party rules-* ────────────────────────────────────────────────────────────

/** The rules themselves, readable by anyone whether or not they have passed. */
async function rulesView(c: CommandContext<AppEnv>, guildId: string, userId: string) {
  const [gate, published] = await Promise.all([
    getRulesGate(c.env.DB, guildId),
    hasPublishedRules(c.env.DB, guildId),
  ])
  // Without either, the guild would be shown the built-in sample rules as if
  // they were its own.
  if (!gate?.enabled && !published) {
    return c.followup({ content: "This server hasn't set up a rules check.", flags: 64 })
  }

  const [config, member] = await Promise.all([
    getRulesConfig(c.env.DB, guildId),
    getMember(c.env.DB, guildId, userId),
  ])
  return c.followup(renderRulesPage(config, 0, member.state === 'approved'))
}

/** `/party rules quiz`: take the check on demand, without the Start button. */
async function rulesQuiz(c: CommandContext<AppEnv>, guildId: string, userId: string) {
  return c.followup(await beginQuiz(c.env, guildId, userId))
}

/**
 * Shared guard. Discord ignores default_member_permissions on subcommands, so
 * this is enforced here rather than declared in the command definition.
 */
function requireModerator(c: CommandContext<AppEnv>): Promise<boolean> {
  return can(c.env, c.interaction.guild_id!, actorFromInteraction(c.interaction), 'rules.moderate')
}

const NO_PERMISSION = 'You need the **Moderate rules check** permission on this server to use this.'

async function rulesPost(c: CommandContext<AppEnv>, guildId: string) {
  if (!(await requireModerator(c))) return c.followup({ content: NO_PERMISSION, flags: 64 })

  const gate = await getRulesGate(c.env.DB, guildId)
  if (!gate?.enabled) {
    return c.followup({ content: "This server hasn't switched the rules check on.", flags: 64 })
  }
  if (!gate.channelId) {
    return c.followup({
      content: 'No rules channel is set. Pick one in the dashboard under **Rules & verification**, then try again.',
      flags: 64,
    })
  }
  try {
    await postRulesMessage(c.env, guildId, gate.channelId)
  } catch (e) {
    log.error('rules post failed', { guildId, channelId: gate.channelId, error: e })
    return c.followup({ content: `Couldn't post in <#${gate.channelId}> — check the bot's permissions there.`, flags: 64 })
  }
  await auditDiscord(c, guildId, '/party rules post', {
    action: 'rules.post',
    summary: 'Posted the rules check message',
    target: { type: 'rules', id: guildId, label: 'Rules check' },
    details: { refs: [{ type: 'channel', id: gate.channelId }] },
  })
  return c.followup({ content: `Posted the rules check in <#${gate.channelId}>.`, flags: 64 })
}

async function rulesApprove(c: CommandContext<AppEnv>, guildId: string, opts: Record<string, any>) {
  if (!(await requireModerator(c))) return c.followup({ content: NO_PERMISSION, flags: 64 })

  const gate = await getRulesGate(c.env.DB, guildId)
  if (!gate?.enabled) {
    return c.followup({ content: "This server hasn't switched the rules check on.", flags: 64 })
  }

  const targetId = opts['member'] as string
  const reason = ((opts['reason'] as string) ?? '').trim().slice(0, 500)
  if (!reason) return c.followup({ content: 'Give a reason — it is recorded against the member.', flags: 64 })

  const { userId: actorId, displayName } = extractMemberInfo(c.interaction)
  const config = await getRulesConfig(c.env.DB, guildId)
  const approved = await approveManually(
    c.env.DB, guildId, targetId, `${displayName} (${actorId})`, reason, config.version,
  )
  if (approved) {
    await auditDiscord(c, guildId, '/party rules approve',
      describeRulesMember('approve', userRef(targetId, resolvedName(c, targetId)), reason))
  }
  return c.followup({
    content: approved
      ? `<@${targetId}> is approved without taking the check. Recorded as your decision; their checks-passed count is unchanged.`
      : `<@${targetId}> is already approved.`,
    flags: 64,
  })
}

async function rulesHistory(c: CommandContext<AppEnv>, guildId: string, opts: Record<string, any>) {
  if (!(await requireModerator(c))) return c.followup({ content: NO_PERMISSION, flags: 64 })

  const targetId = opts['member'] as string
  const [member, history] = await Promise.all([
    getMember(c.env.DB, guildId, targetId),
    memberHistory(c.env.DB, guildId, targetId),
  ])
  // A reason can be 500 characters and there can be ten of them, which is well
  // past Discord's 2000-character message limit — so each line is trimmed, and
  // the whole reply is clipped as a backstop.
  const lines = history.length === 0
    ? '*No history yet.*'
    : history.map(e => {
      const when = `<t:${Math.floor(e.createdAt / 1000)}:d>`
      const reason = e.reason.length > 120 ? e.reason.slice(0, 119) + '…' : e.reason
      return `\`${e.kind}\` ${when} — ${reason}${e.actor ? ` *(${e.actor})*` : ''}`
    }).join('\n')

  const content = `**<@${targetId}>**\n${formatStatus(member)}\n\n**Recent history**\n${lines}`
  return c.followup({
    content: content.length > 1990 ? content.slice(0, 1989) + '…' : content,
    flags: 64,
  })
}

async function rulesChange(
  c: CommandContext<AppEnv>, guildId: string, opts: Record<string, any>, disciplinary: boolean,
) {
  if (!(await requireModerator(c))) return c.followup({ content: NO_PERMISSION, flags: 64 })

  const targetId = opts['member'] as string
  const reason = ((opts['reason'] as string) ?? '').trim().slice(0, 500)
  if (!reason) return c.followup({ content: 'Give a reason — it is recorded against the member.', flags: 64 })

  const { userId: actorId, displayName } = extractMemberInfo(c.interaction)
  const result = await changeApproval(c.env, guildId, targetId, {
    disciplinary, reason, actor: `${displayName} (${actorId})`,
  })
  await auditDiscord(c, guildId, disciplinary ? '/party rules revoke' : '/party rules reset',
    describeRulesMember(disciplinary ? 'revoke' : 'reset', userRef(targetId, resolvedName(c, targetId)), reason))
  return c.followup({ content: `<@${targetId}> — ${result.message}`, flags: 64 })
}

async function rulesStatus(c: CommandContext<AppEnv>, guildId: string, userId: string) {
  const gate = await getRulesGate(c.env.DB, guildId)
  if (!gate?.enabled) {
    return c.followup({ content: "This server hasn't switched the rules check on.", flags: 64 })
  }
  const member = await getMember(c.env.DB, guildId, userId)
  const hint = member.state === 'approved'
    ? ''
    : '\n\nTake it with `/party rules quiz`, or the **Start rules check** button in the rules channel.'
  return c.followup({ content: formatStatus(member) + hint, flags: 64 })
}

// ── /party link ───────────────────────────────────────────────────────────────

async function link(c: CommandContext<AppEnv>, guildId: string, userId: string) {
  const { displayName } = extractMemberInfo(c.interaction)

  const code = generateLinkCode()
  await writeLinkCode(c.env.DB, code, { guildId, discordUserId: userId, displayName })

  return c.followup({
    content: `Your link code: \`${code}\` — enter it in the PartyBot desktop app to link your account. The code expires in 10 minutes; the link itself stays active.`,
    flags: 64,
  })
}

// ── /party admin ────────────────────────────────────────────────────────────

async function adminLink(c: CommandContext<AppEnv>, guildId: string, userId: string) {
  const base = c.env.PUBLIC_BASE_URL
  if (!base || !c.env.ADMIN_SESSION_SECRET) {
    return c.followup({ content: 'Admin login is not configured on this bot.', flags: 64 })
  }
  if (!(await isAdmin(c.env.DB, guildId, userId))) {
    return c.followup({
      content: "You're not on this server's admin allow-list. Ask a super admin to add you in the admin panel's **Admins** page.",
      flags: 64,
    })
  }

  const { displayName } = extractMemberInfo(c.interaction)
  const token = generateAdminToken()
  await writeAdminLinkToken(c.env.DB, token, { guildId, userId, displayName })
  await auditDiscord(c, guildId, '/party admin', {
    action: 'admin.login_link',
    summary: 'Requested a dashboard login link',
  })
  const url = `<${normalizeBaseUrl(base)}/auth/login?token=${token}>`

  return c.followup({
    content: `**Admin panel login:** ${url}\n\nThis link is single-use and expires in 24 hours. Don't share it — anyone who opens it signs in as you.`,
    flags: 64,
  })
}

// ── /party clear (admin) ──────────────────────────────────────────────────────

async function clearAll(c: CommandContext<AppEnv>, guildId: string) {
  if (!(await can(c.env, guildId, actorFromInteraction(c.interaction), 'party.clear'))) {
    return c.followup({ content: 'Only server admins can clear all parties.', flags: 64 })
  }

  // History sessions close with the parties, so note them first for the audit log.
  const live = await parties.listParties(c.env.DB, guildId)
  const sessions = new Map(await Promise.all(live.map(async p =>
    [p.id, await history.activeSessionId(c.env.DB, guildId, p.id).catch(() => null)] as const)))

  const cleared = await parties.disbandAllParties(c.env.DB, guildId)
  if (cleared.length === 0) return c.followup({ content: 'No active parties to clear.', flags: 64 })

  await Promise.all(cleared.map(party => tryMarkDisbanded(c.env, party)))
  await auditDiscord(c, guildId, '/party clear', {
    action: 'party.clear',
    summary: `Cleared all parties (${cleared.length})`,
    details: { count: cleared.length, refs: cleared.map(p => partyRef(p, sessions.get(p.id))) },
  })

  return c.followup({ content: `Cleared ${cleared.length} ${cleared.length === 1 ? 'party' : 'parties'}.`, flags: 64 })
}

// ── /party banlist (modal) ────────────────────────────────────────────────────

async function openBanlistModal(c: CommandContext<AppEnv>) {
  const guildId = c.interaction.guild_id!
  const { userId } = extractMemberInfo(c.interaction)

  const partyId = await parties.getUserPartyId(c.env.DB, guildId, userId)
  if (!partyId) {
    return c.flags('EPHEMERAL').res({ content: "You're not in a party.", flags: 64 })
  }

  const party = await parties.getParty(c.env.DB, guildId, partyId)
  if (!party) return c.flags('EPHEMERAL').res({ content: 'Party not found.', flags: 64 })
  if (party.ownerId !== userId) {
    return c.flags('EPHEMERAL').res({ content: ownerOnly(party, 'set the banlist'), flags: 64 })
  }

  const current = (party.banlist?.source ?? []).join('\n')
  const input = makeTextInput('banlist', undefined, 2)
    .required(false)
    .max_length(2000)
    .placeholder('Aatrox\nAhri\nAkali\n...')
  if (current) input.value(current)

  // custom_value rides after the ';' in custom_id and comes back as c.ref.custom_value.
  return c.resModal(
    makeModal('party_banlist', 'Edit party banlist', [
      makeLabel('Banlist (one champion per line)', input),
    ]).custom_value(partyId),
  )
}

export async function handleBanlistModal(c: ModalContext<AppEnv>) {
  return c.flags('EPHEMERAL').resDefer(async (c) => {
    checkFollowups(c, 'banlist modal')
    const partyId = c.ref.custom_value
    const guildId = c.interaction.guild_id!
    const { userId } = extractMemberInfo(c.interaction)

    if (!partyId) return c.followup({ content: 'Missing party context.', flags: 64 })

    const banlist = ((c.var as Record<string, unknown>)['banlist'] as string | undefined) ?? ''
    const result = await parties.setBanlist(c.env.DB, guildId, partyId, userId, banlist)

    if (result.status === 'not_found') return c.followup({ content: 'Party not found.', flags: 64 })
    if (result.status === 'unauthorized') {
      return c.followup({ content: ownerOnly(result.data, 'set the banlist'), flags: 64 })
    }

    await trySyncEmbed(c.env, result.data)
    const count = result.data?.banlist?.source.length ?? 0
    const msg = count === 0 ? 'Banlist cleared.' : `Banlist updated — ${count} entr${count === 1 ? 'y' : 'ies'}.`
    return c.followup({ content: msg, flags: 64 })
  })
}

// ── /party disband ────────────────────────────────────────────────────────────

async function disband(c: CommandContext<AppEnv>, guildId: string, userId: string) {
  const partyId = await parties.getUserPartyId(c.env.DB, guildId, userId)
  if (!partyId) return c.followup({ content: "You're not in a party.", flags: 64 })

  const result = await parties.disbandParty(c.env.DB, guildId, partyId, userId)

  if (result.status === 'not_found')    return c.followup({ content: 'Party not found.', flags: 64 })
  if (result.status === 'unauthorized') return c.followup({ content: ownerOnly(result.data, 'disband the party'), flags: 64 })

  const party = result.data!
  const updated = await tryMarkDisbanded(c.env, party)
  // Saying "disbanded" while the embed still sits there with live buttons is
  // worse than saying nothing — the party is gone either way.
  const note = updated === 0 && party.embedChannelId
    ? " I couldn't update the party message in the channel, so you may need to delete it yourself."
    : ''

  return c.followup({ content: `**${party.name}** has been disbanded.${note}`, flags: 64 })
}
