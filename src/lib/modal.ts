/**
 * The /party create and /party edit modals: building them, and reading their
 * submits. Both are routed by discord-hono (src/index.ts), which flattens
 * Label-wrapped fields into `c.var` (text inputs as strings, selects as
 * arrays of picked values) and hands back what follows the ';' in the
 * custom_id as `c.ref.custom_value`.
 */

import { makeChannelSelect, makeLabel, makeModal, makeStringSelect, makeTextInput } from 'discord-hono'
import type { SelectMenuDefaultValueType } from 'discord-api-types/v10'
import type { GuildSettings, PartyData } from '../types'
import { MAX_ENABLED_GAMES, enabledGames } from './games'

export const CREATE_MODAL_PREFIX = 'party_create'
export const EDIT_MODAL_PREFIX = 'party_edit'

const VOICE_CHANNEL = 2

/**
 * Discord caps a modal at five components and both modals already use all
 * five, so the rules toggle is a command option instead and rides in the
 * custom_id. 'rules' turns it on, 'norules' off, absent leaves it alone.
 */
function rulesValue(rulesRequired?: boolean): string | undefined {
  return rulesRequired == null ? undefined : rulesRequired ? 'rules' : 'norules'
}

function parseRulesValue(part: string | undefined): boolean | undefined {
  if (part === 'rules') return true
  if (part === 'norules') return false
  return undefined
}

/**
 * What rode in a create modal's custom_id: the rules choice and whether the
 * party is posted unclaimed. Older modals carry just 'rules' / 'norules'.
 */
export function parseCreateModalValue(customValue: string | undefined): { rulesRequired?: boolean; unclaimed: boolean } {
  const parts = (customValue ?? '').split(';')
  return {
    rulesRequired: parseRulesValue(parts.find(p => p === 'rules' || p === 'norules')),
    unclaimed: parts.includes(UNCLAIMED_VALUE),
  }
}

/** Whether a create modal was opened with the rules check requested. */
export function createModalRules(customValue: string | undefined): boolean | undefined {
  return parseCreateModalValue(customValue).rulesRequired
}

const UNCLAIMED_VALUE = 'unclaimed'

/** Party ID and the requested rules change (undefined = leave unchanged). */
export function parseEditModalValue(customValue: string | undefined): { partyId: string; rulesRequired?: boolean } {
  const [partyId = '', rules] = (customValue ?? '').split(';')
  return { partyId, rulesRequired: parseRulesValue(rules) }
}

export interface ModalFields {
  name: string
  description: string
  capacity: string
  game: string
  voiceChannelId: string
}

/** The five fields, from discord-hono's `c.var` for a create or edit submit. */
export function readModalFields(vars: Record<string, unknown>): ModalFields {
  const one = (key: string): string => {
    const v = vars[key]
    if (Array.isArray(v)) return typeof v[0] === 'string' ? v[0] : ''
    return typeof v === 'string' ? v : ''
  }
  return {
    name:           one('name'),
    description:    one('description'),
    capacity:       one('capacity'),
    game:           one('game'),
    voiceChannelId: one('voice-channel'),
  }
}

/** Up to 25 games as select options, with `selected` marked as the default. */
function gameSelect(games: string[], selected: string | undefined) {
  return makeStringSelect('game', [])
    .options(games.slice(0, MAX_ENABLED_GAMES).map(g => ({ label: g, value: g, default: g === selected })))
    .min_values(1)
    .max_values(1)
}

function voiceSelect(current?: string) {
  const select = makeChannelSelect('voice-channel')
    .channel_types([VOICE_CHANNEL])
    .min_values(1)
    .max_values(1)
  if (current) select.default_values([{ id: current, type: 'channel' as SelectMenuDefaultValueType.Channel }])
  return select
}

export function buildEditModalJSON(party: PartyData, settings: GuildSettings, rulesRequired?: boolean) {
  // The party's game is always offered, even if it's since been switched off.
  let games = enabledGames(settings)
  if (!games.includes(party.game)) games = [party.game, ...games]
  const rules = rulesValue(rulesRequired)

  return makeModal(EDIT_MODAL_PREFIX, 'Edit party', [
    makeLabel('Name', makeTextInput('name').value(party.name).required(true).max_length(100)),
    makeLabel('Description', makeTextInput('description', undefined, 2)
      .value(party.description || '').required(false).max_length(1000)),
    makeLabel('Player cap (2–50)', makeTextInput('capacity')
      .value(String(party.maxSize)).required(true).min_length(1).max_length(2)),
    makeLabel('Game', gameSelect(games, party.game)),
    makeLabel('Voice channel', voiceSelect(party.voiceChannelId)),
  ]).custom_value(rules ? `${party.id};${rules}` : party.id)
}

export function buildCreateModalJSON(displayName: string, settings: GuildSettings, rulesRequired?: boolean, unclaimed = false) {
  const allowed = enabledGames(settings).slice(0, MAX_ENABLED_GAMES)
  const defaultGame = allowed.includes('Other') ? 'Other' : allowed[0]
  const name = makeTextInput('name').required(false).max_length(100)
  // Nobody's name belongs on a party nobody owns yet.
  if (unclaimed) name.placeholder('e.g. Friday Arena')
  else name.value(`${displayName}'s party`)
  const modal = makeModal(CREATE_MODAL_PREFIX, unclaimed ? 'Post an unclaimed party' : 'Create party', [
    makeLabel('Name', name),
    makeLabel('Description', makeTextInput('description', undefined, 2)
      .required(false).max_length(1000).placeholder('Notes, rules, anything…')),
    makeLabel('Player cap (2–50)', makeTextInput('capacity')
      .value(String(settings.defaultCap)).required(true).min_length(1).max_length(2)),
    makeLabel('Game', gameSelect(allowed, defaultGame)),
    makeLabel('Voice channel', voiceSelect()),
  ])
  const value = [rulesValue(rulesRequired), unclaimed ? UNCLAIMED_VALUE : undefined].filter(Boolean).join(';')
  return value ? modal.custom_value(value) : modal
}
