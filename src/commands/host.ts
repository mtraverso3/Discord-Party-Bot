/**
 * /party host: start a party from one of the server's templates in one step.
 * The command opens a modal already filled in from the template; submitting
 * it posts the party. Meant for hosts who just want a lobby up: the template
 * picks the game, cap, channel and banlist, and whether the party starts with
 * the host as owner or unclaimed for the players to sort out.
 */

import {
  makeChannelSelect, makeLabel, makeModal, makeRadioGroup, makeTextInput,
  type AutocompleteContext, type CommandContext, type ModalContext,
} from 'discord-hono'
import type { SelectMenuDefaultValueType } from 'discord-api-types/v10'
import type { AppEnv, PartyTemplate, TemplateHostMode } from '../types'
import { extractMemberInfo, isPartyHost } from '../lib/party'
import { expandHostName, spawnParty } from '../lib/spawn'
import { checkFollowups } from '../lib/followup'
import { readModalFields } from '../lib/modal'
import { rulesErrorMessage } from '../lib/rules'
import { log } from '../lib/telemetry'
import * as parties from '../store/parties'
import { findTemplate, getTemplate, getTemplates, pickHostTemplate } from '../store/templates'

export const HOST_MODAL_PREFIX = 'party_host'

const VOICE_CHANNEL = 2
const HOSTS_ONLY = 'Only hosts can use `/party host`: dashboard admins and members with **Manage Server**.'
const NO_TEMPLATES = 'This server has no party templates yet. An admin adds them in the dashboard, under **Templates**.'

function hostModeValue(v: unknown): TemplateHostMode | undefined {
  return v === 'runner' || v === 'unclaimed' ? v : undefined
}

export function buildHostModalJSON(t: PartyTemplate, hostName: string) {
  const name = makeTextInput('name').required(false).max_length(100)
  const title = expandHostName(t.name, hostName)
  if (title) name.value(title)
  else name.placeholder(`Defaults to "${hostName}'s party"`.slice(0, 100))

  const description = makeTextInput('description', undefined, 2).required(false).max_length(1000)
  if (t.description) description.value(t.description)

  const runs = makeRadioGroup('host-mode', []).options([
    { value: 'unclaimed', label: 'Nobody yet', description: 'Players join and one of them claims it to run it', default: t.hostMode === 'unclaimed' },
    { value: 'runner', label: 'Me', description: "You're the owner and in the party", default: t.hostMode === 'runner' },
  ])

  const voice = makeChannelSelect('voice-channel')
    .channel_types([VOICE_CHANNEL])
    .min_values(0)
    .max_values(1)
    .required(false)
  if (t.voiceChannelId) voice.default_values([{ id: t.voiceChannelId, type: 'channel' as SelectMenuDefaultValueType.Channel }])

  return makeModal(HOST_MODAL_PREFIX, `Start: ${t.label}`.slice(0, 45), [
    makeLabel('Name', name),
    makeLabel('Description', description),
    makeLabel('Who runs it?', runs),
    makeLabel('Voice channel', voice),
  ]).custom_value(t.id)
}

/** `/party host [template]`: answer with the modal, or say why not. */
export async function openHostModal(c: CommandContext<AppEnv>, templateQuery: string | undefined) {
  const guildId = c.interaction.guild_id!
  const { userId, displayName } = extractMemberInfo(c.interaction)
  const refuse = (content: string) => c.flags('EPHEMERAL').res({ content, flags: 64 })

  const [host, templates] = await Promise.all([
    isPartyHost(c.env, c.interaction, guildId, userId),
    getTemplates(c.env.DB, guildId),
  ])
  if (!host) return refuse(HOSTS_ONLY)
  if (templates.length === 0) return refuse(NO_TEMPLATES)

  const query = (templateQuery ?? '').trim()
  const template = query ? findTemplate(templates, query) : pickHostTemplate(templates)
  if (!template) {
    const names = templates.slice(0, 10).map(t => `**${t.label}**`).join(', ')
    return refuse(query
      ? `There's no template called "${query.slice(0, 100)}". This server has: ${names}.`
      : `Pick a template with \`/party host template:\`. This server has: ${names}. An admin can mark one as the default in the dashboard so \`/party host\` uses it.`)
  }
  return c.resModal(buildHostModalJSON(template, displayName))
}

export async function handleHostModal(c: ModalContext<AppEnv>) {
  return c.flags('EPHEMERAL').resDefer(async (c) => {
    checkFollowups(c, 'host modal')
    const reply = (content: string) => c.followup({ content })
    const interaction = c.interaction
    const guildId = interaction.guild_id!
    try {
      const { userId, username, displayName } = extractMemberInfo(interaction)
      const vars = c.var as Record<string, unknown>
      const fields = readModalFields(vars)
      const picked = vars['host-mode']
      const mode = hostModeValue(Array.isArray(picked) ? picked[0] : picked)

      // Re-check: the template may have changed, or gone, while the modal was open.
      const [host, template] = await Promise.all([
        isPartyHost(c.env, interaction, guildId, userId),
        getTemplate(c.env.DB, guildId, c.ref.custom_value ?? ''),
      ])
      if (!host) return reply(HOSTS_ONLY)
      if (!template) return reply('That template was deleted. Try `/party host` again.')

      const unclaimed = (mode ?? template.hostMode) === 'unclaimed'
      if (!unclaimed) {
        const current = await parties.getUserPartyId(c.env.DB, guildId, userId)
        if (current) return reply(`You're already in party \`${current}\`. Leave it first, or pick **Nobody yet** to post it unclaimed.`)
      }

      const channelId = template.channelId ?? interaction.channel_id!
      const result = await spawnParty(c.env, guildId, {
        unclaimed,
        owner: unclaimed ? undefined : { id: userId, username, displayName },
        channelId,
        channelTrusted: !template.channelId,
        name: fields.name.trim() || expandHostName(template.name, unclaimed ? undefined : displayName),
        description: fields.description,
        game: template.game,
        maxSize: template.maxSize,
        voiceChannelId: fields.voiceChannelId || undefined,
        banlist: template.banlist,
        rulesRequired: template.rulesRequired,
      }, userId)
      if (!result.ok) {
        // e.g. the template's channel was deleted since it was saved.
        const hint = /channel/i.test(result.error) ? " Check the template's channels in the dashboard." : ''
        return reply(`Couldn't post it: ${result.error.replace(/\.?$/, '.')}${hint}`)
      }

      const where = template.channelId ? ` in <#${template.channelId}>` : ''
      const gated = result.party.rulesRequired ? ' Members must pass the rules check to join.' : ''
      return reply(unclaimed
        ? `Posted **${result.party.name}**${where}, unclaimed. Players can join now, and whoever claims it runs it.${gated}`
        : `Posted **${result.party.name}**${where}. You're hosting it.${gated}`)
    } catch (e) {
      log.error('host modal error', { guildId, error: e })
      return reply(rulesErrorMessage(e) ?? 'Something went wrong. Please try again.')
    }
  })
}

/** Autocomplete for `/party host template:`, by label. */
export async function hostTemplateChoices(c: AutocompleteContext<AppEnv>, guildId: string, typed: string) {
  const q = typed.trim().toLowerCase()
  return (await getTemplates(c.env.DB, guildId))
    .filter(t => t.label.toLowerCase().includes(q))
    .slice(0, 25)
    .map(t => ({ name: (t.isDefault ? `${t.label} (default)` : t.label).slice(0, 100), value: t.id }))
}
