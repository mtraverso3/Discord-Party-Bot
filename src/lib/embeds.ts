import type { PartyData } from '../types'

// The party ID as it appears in the embed footer — also what
// isPartyEmbedMessage matches on, so the two stay in step.
function partyIdFooter(party: PartyData): string {
  return `ID: ${party.id}`
}

// A party with no owner yet (store/parties UNCLAIMED). Kept local so the
// embed builders stay free of store imports.
function unclaimed(party: PartyData): boolean {
  return party.ownerId === ''
}


function embedColor(party: PartyData): number {
  if (party.isClosed) return 0xed4245
  if (unclaimed(party)) return 0x5865f2
  if (party.members.length >= party.maxSize) return 0xfee75c
  return 0x57f287
}

/**
 * `rulesEnforced` is whether the check is actually being applied to this party
 * right now — the party asked for it *and* the server still runs one. It is
 * separate from party.rulesRequired, which is the party's stored setting and
 * survives the server switching the feature off.
 */
/**
 * The `1.` label in front of a list row, padded on the right to the widest
 * number in the list so the names after it line up (`1. ` next to `15.`).
 */
export function listNumber(index: number, count: number): string {
  return `\`${`${index + 1}.`.padEnd(String(count).length + 1)}\``
}

export function buildPartyEmbed(party: PartyData, rulesEnforced = party.rulesRequired) {
  const isFull = party.members.length >= party.maxSize
  const statusLabel = party.isClosed ? 'CLOSED' : unclaimed(party) ? 'UNCLAIMED' : isFull ? 'FULL' : 'OPEN'

  const memberLines = party.members.map((m, i) => {
    const ign = m.ign ? ` *(${m.ign})*` : ''
    const host = m.userId === party.ownerId ? ' · host' : ''
    const away = m.away ? ' · away' : ''
    const assigned = party.banlist?.assignments[m.userId]
    const ban = assigned ? ` · ban **${assigned}**` : ''
    return `${listNumber(i, party.members.length)} <@${m.userId}>${ign}${host}${away}${ban}`
  })
  const queueLines = party.queue.map((q, i) => {
    const ign = q.ign ? ` *(${q.ign})*` : ''
    return `${listNumber(i, party.queue.length)} <@${q.userId}>${ign}`
  })

  const awayCount = party.members.filter(m => m.away).length
  const membersName = `Members — ${party.members.length}/${party.maxSize}`
    + (awayCount > 0 ? ` · ${awayCount} away` : '')
  const queueName = `Queue — ${party.queue.length} waiting`
  const voice = party.voiceChannelId
    ? { name: 'Voice Channel', value: `<#${party.voiceChannelId}>`, inline: true }
    : null

  // Owned parties mark the owner in the member list; an unclaimed one says
  // up front that nobody is running it yet, and who put it up.
  const hostField: EmbedField[] = unclaimed(party)
    ? [{
        name: 'Host',
        value: 'Nobody yet. Press **Claim** to host this party.'
          + (party.createdBy ? `\nPosted by <@${party.createdBy}>` : ''),
      }]
    : []

  const embed = {
    title: party.name,
    description: party.description || undefined,
    color: embedColor(party),
    fields: hostField,
    footer: {
      text: `${party.game} · ${statusLabel}`
        + (rulesEnforced ? ' · Rules check required' : '')
        + ` · ${partyIdFooter(party)}`,
    },
    timestamp: new Date(party.createdAt).toISOString(),
  }

  let budget = EMBED_MAX - embedSize(embed) - (voice ? voice.name.length + voice.value.length : 0)
  const members = memberLines.length > 0
    ? listFields(membersName, memberLines, budget - (queueLines.length > 0 ? QUEUE_RESERVE : 0))
    : [{ name: membersName, value: '*No members yet*' }]
  budget -= fieldsSize(members)
  embed.fields.push(...members)
  if (voice) embed.fields.push(voice)
  if (queueLines.length > 0) embed.fields.push(...listFields(queueName, queueLines, budget))
  return embed
}

// Discord's embed limits.
const FIELD_VALUE_MAX = 1024
const EMBED_MAX = 6000
// Keeps one oversized entry (a long banlist line) from crowding out the rest.
const LINE_MAX = 200
// Held back from the member list so a long roster can't squeeze out the queue.
const QUEUE_RESERVE = 150
const CONTINUED = '​'

interface EmbedField { name: string; value: string; inline?: boolean }

function clip(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + '…' : s
}

function fieldsSize(fields: EmbedField[]): number {
  return fields.reduce((n, f) => n + f.name.length + f.value.length, 0)
}

/** The characters Discord counts toward an embed's total. */
export function embedSize(embed: { title?: string; description?: string | null; fields?: EmbedField[]; footer?: { text?: string } }): number {
  return (embed.title?.length ?? 0) + (embed.description?.length ?? 0)
    + fieldsSize(embed.fields ?? []) + (embed.footer?.text?.length ?? 0)
}

/**
 * One line per entry, spread over as many fields as the per-field limit needs.
 * Anything past `budget` characters is summarised as "…and N more".
 */
function listFields(name: string, lines: string[], budget: number): EmbedField[] {
  const values: string[][] = [[]]
  let used = name.length
  const valueLength = (v: string[]) => v.reduce((n, l) => n + l.length, 0) + Math.max(v.length - 1, 0)

  for (let i = 0; i < lines.length; i++) {
    const line = clip(lines[i]!, LINE_MAX)
    const more = `…and ${lines.length - i} more`
    const current = values.at(-1)!
    const newField = current.length > 0 && valueLength(current) + 1 + line.length > FIELD_VALUE_MAX
    const cost = line.length + (newField ? CONTINUED.length : current.length > 0 ? 1 : 0)
    const last = i === lines.length - 1
    if (used + cost + (last ? 0 : more.length + 2) > budget) {
      if (current.length > 0 && valueLength(current) + 1 + more.length > FIELD_VALUE_MAX) values.push([])
      values.at(-1)!.push(more)
      break
    }
    if (newField) values.push([])
    values.at(-1)!.push(line)
    used += cost
  }

  return values.map((v, i) => ({ name: i === 0 ? name : CONTINUED, value: v.join('\n') }))
}

/**
 * Whether `message` is one of our embeds for this exact party *run*. The
 * footer ID pins the party, and the embed timestamp — which is the party's
 * creation time — pins the run, so a leftover message from an older party
 * that happened to draw the same short ID never matches. Callers still have
 * to confirm the message was posted by the bot.
 */
export function isPartyEmbedMessage(
  message: { embeds?: Array<{ timestamp?: string; footer?: { text?: string } }> },
  party: PartyData,
): boolean {
  const embed = message.embeds?.[0]
  if (!embed?.footer?.text?.endsWith(partyIdFooter(party))) return false
  // Discord echoes the timestamp back with its own precision and offset
  // format, so compare the instants at second granularity, not the strings.
  const posted = Date.parse(embed.timestamp ?? '')
  return !Number.isNaN(posted) && Math.floor(posted / 1000) === Math.floor(party.createdAt / 1000)
}

export function buildPartyComponents(party: PartyData) {
  const isFull = party.members.length >= party.maxSize
  const showQueue = isFull || party.isClosed

  const joinButton = showQueue
    ? { type: 2, style: 2, label: 'Join Queue', custom_id: `party_queue;${party.id}` }
    : { type: 2, style: 3, label: 'Join', custom_id: `party_join;${party.id}` }

  const leaveButton = { type: 2, style: 4, label: 'Leave', custom_id: `party_leave;${party.id}` }
  // Members toggle an away marker next to their name.
  const awayButton = { type: 2, style: 2, label: 'Away', custom_id: `party_away;${party.id}` }
  const buttons: object[] = [joinButton, leaveButton, awayButton]
  // Only while nobody owns it; the embed loses the button once it's claimed.
  if (unclaimed(party)) buttons.push({ type: 2, style: 1, label: 'Claim', custom_id: `party_claim;${party.id}` })

  return [{ type: 1, components: buttons }]
}

// ── Help pages ──────────────────────────────────────────────────────────────

export const HELP_PAGES = 3

const SOURCE_URL = 'https://github.com/mtraverso3/Discord-Party-Bot'

export function buildHelpEmbed(page: number) {
  if (page === 1) {
    return {
      title: 'PartyBot — Getting Started',
      color: 0x5865f2,
      description: 'How to make and join parties.',
      fields: [
        {
          name: '1. Make a party',
          value: 'Run `/party create` and fill in the game, player cap and voice channel.',
        },
        {
          name: '2. Set your in-game name',
          value: 'Run `/party ign` with the game and your in-game name. It is saved and shown next to your name in parties.',
        },
        {
          name: '3. Join a party',
          value: 'Press **Join** on a party message, or find one with `/party list` and run `/party join`.\n\n`/party leave` leaves it. **Away** marks you as away; press it again when you\'re back.',
        },
        {
          name: '4. Rules check (some servers)',
          value: 'Parties showing **Rules check required** need you to pass the server\'s rules check first.\n`/party rules read`: read the rules\n`/party rules quiz`: take the check\n`/party rules status`: your status',
        },
      ],
      footer: { text: 'Page 1 / 3 · Getting Started' },
    }
  }

  if (page === 2) {
    return {
      title: 'PartyBot — Host Controls',
      color: 0x5865f2,
      description: 'Commands for the host of a party.',
      fields: [
        {
          name: 'Members',
          value: '`/party adduser @user`: add a member\n`/party remove @user`: remove a member\n`/party promote @user`: make them the host',
        },
        {
          name: 'Queue',
          value: '`/party close`: new joiners go to the queue\n`/party open`: reopen and let the queue in\n`/party approve @user`: let a queued player in\n`/party deny @user`: remove a player from the queue',
        },
        {
          name: 'Adjust',
          value: "`/party edit`: name, description, player cap, game and voice channel\n`/party banlist`: bans assigned to members in join order\n`/party bump`: repost the party at the bottom of the channel",
        },
        {
          name: 'End',
          value: '`/party disband`: end the party\nIdle parties disband on their own: after 2h with one member, 6h with a few, 12h when full or with a queue.',
        },
        {
          name: 'Unclaimed parties',
          value: "`/party create unclaimed:True` posts a party with no host (needs **Manage unclaimed parties**). Anyone can join it. Pressing **Claim** or running `/party claim` makes you the host. Unclaimed parties can't be closed and disband after 12h idle.",
        },
        {
          name: 'Start from a template',
          value: "`/party host` posts the server's default template, or another with `template:` (needs **Post from templates**). The template sets whether you host it or it starts unclaimed.",
        },
      ],
      footer: { text: 'Page 2 / 3 · Host Controls' },
    }
  }

  return {
    title: 'PartyBot — About',
    color: 0x5865f2,
    description: 'Runs on Cloudflare Workers + D1. Open source.',
    fields: [
      {
        name: 'Source code',
        value: `[${SOURCE_URL.replace('https://', '')}](${SOURCE_URL})`,
      },
      {
        name: 'Contact',
        value: 'Message **@mtraverso** or **@aureateAnatidae** about bugs or feature requests.',
      },
    ],
    footer: { text: 'Page 3 / 3 · About' },
  }
}

export function buildHelpComponents(page: number) {
  return [{
    type: 1,
    components: [
      {
        type: 2,
        style: 2,
        label: '◀ Previous',
        custom_id: `help_page;${page - 1}`,
        disabled: page <= 1,
      },
      {
        type: 2,
        style: 2,
        label: 'Next ▶',
        custom_id: `help_page;${page + 1}`,
        disabled: page >= HELP_PAGES,
      },
    ],
  }]
}

export function buildDisbandedEmbed(party: PartyData, reason?: string) {
  return {
    title: `~~${party.name}~~`,
    description: reason ? `This party has been disbanded: ${reason}.` : 'This party has been disbanded.',
    color: 0x36393f,
    footer: { text: `${party.game} · DISBANDED` },
    timestamp: new Date().toISOString(),
  }
}
