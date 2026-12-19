/**
 * /party host: put up a party from the server's default template, with no
 * form and no questions. The template decides everything: name, game, cap,
 * channels, banlist, rules check, and whether the party starts with the host
 * as owner or unclaimed for the players to sort out.
 */

import type { AutocompleteContext, CommandContext } from 'discord-hono'
import type { AppEnv } from '../types'
import { extractMemberInfo, isPartyHost } from '../lib/party'
import { spawnParty } from '../lib/spawn'
import * as parties from '../store/parties'
import { getGuildSettings } from '../store/settings'
import { findTemplate, getTemplates, pickHostTemplate } from '../store/templates'

const HOSTS_ONLY = 'On this server only hosts can use `/party host`: server admins and PartyBot admins.'
const NO_TEMPLATES = 'This server has no party templates yet. An admin adds them in the dashboard, under **Templates**.'

/** `/party host [template]`, inside the deferred reply. */
export async function hostParty(c: CommandContext<AppEnv>, guildId: string, templateQuery: string | undefined) {
  const reply = (content: string) => c.followup({ content, flags: 64 })
  const { userId, username, displayName } = extractMemberInfo(c.interaction)

  const [settings, templates] = await Promise.all([
    getGuildSettings(c.env.DB, guildId),
    getTemplates(c.env.DB, guildId),
  ])
  // The dashboard's "Who can use /party host" setting; hosts by default.
  if (settings.hostPolicy !== 'anyone' && !(await isPartyHost(c.env, c.interaction, guildId, userId))) {
    return reply(HOSTS_ONLY)
  }
  if (templates.length === 0) return reply(NO_TEMPLATES)

  const query = (templateQuery ?? '').trim()
  const template = query ? findTemplate(templates, query) : pickHostTemplate(templates)
  if (!template) {
    const names = templates.slice(0, 10).map(t => `**${t.label}**`).join(', ')
    return reply(query
      ? `There's no template called "${query.slice(0, 100)}". This server has: ${names}.`
      : `This server has no default template. An admin marks one as the default in the dashboard, under **Templates**. Templates: ${names}.`)
  }

  const unclaimed = template.hostMode === 'unclaimed'
  if (!unclaimed) {
    const current = await parties.getUserPartyId(c.env.DB, guildId, userId)
    if (current) return reply(`You're already in party \`${current}\`. Leave it first.`)
  }

  const result = await spawnParty(c.env, guildId, {
    unclaimed,
    owner: unclaimed ? undefined : { id: userId, username, displayName },
    channelId: template.channelId ?? c.interaction.channel_id!,
    channelTrusted: !template.channelId,
    // The host's name fills {host} even when nobody owns the party yet.
    name: template.name.replace(/\{host\}/gi, displayName),
    description: template.description,
    game: template.game,
    maxSize: template.maxSize,
    voiceChannelId: template.voiceChannelId,
    banlist: template.banlist,
    rulesRequired: template.rulesRequired,
  }, userId)
  if (!result.ok) {
    // e.g. the template's channel was deleted since it was saved.
    const hint = /channel/i.test(result.error) ? " Check the template's channels in the dashboard." : ''
    return reply(`Couldn't post it: ${result.error.replace(/\.?$/, '.')}${hint}`)
  }

  const where = template.channelId ? ` in <#${template.channelId}>` : ''
  return reply(unclaimed
    ? `Posted **${result.party.name}**${where}, unclaimed.`
    : `Posted **${result.party.name}**${where}. You're hosting it.`)
}

/** Autocomplete for `/party host template:`, by label. */
export async function hostTemplateChoices(c: AutocompleteContext<AppEnv>, guildId: string, typed: string) {
  const q = typed.trim().toLowerCase()
  return (await getTemplates(c.env.DB, guildId))
    .filter(t => t.label.toLowerCase().includes(q))
    .slice(0, 25)
    .map(t => ({ name: (t.isDefault ? `${t.label} (default)` : t.label).slice(0, 100), value: t.id }))
}
