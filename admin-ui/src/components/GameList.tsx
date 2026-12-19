import { useState } from 'react'
import { ChevronRight, Gamepad2 } from 'lucide-react'
import type { GameParticipant, PartyGame } from '../types'
import { cn } from '@/lib/utils'
import { fmtAbs, relTime } from '../lib/time'
import { championIconUrl, useLoadoutCatalog, type AugmentRarity, type LoadoutAsset, type LoadoutCatalog } from '../lib/lolAssets'
import { HoverCard } from './HoverCard'
import { LeagueText } from './LeagueText'
import { CopyId, EmptyState } from './common'
import { Card } from './ui/card'

// Common League queue IDs → a short human label. Anything unmapped shows the
// raw id so we never hide information we simply haven't named yet.
const QUEUE_LABELS: Record<number, string> = {
  0: 'Custom',
  400: 'Normal Draft',
  420: 'Ranked Solo',
  430: 'Normal Blind',
  440: 'Ranked Flex',
  450: 'ARAM',
  700: 'Clash',
  830: 'Co-op vs AI',
  840: 'Co-op vs AI',
  850: 'Co-op vs AI',
  900: 'URF',
  1700: 'Arena',
  1710: 'Arena',
  1750: 'Arena',
  1900: 'URF',
  2400: 'ARAM Mayhem',
}

function queueLabel(id?: number): string | null {
  if (id == null) return null
  return QUEUE_LABELS[id] ?? `Queue ${id}`
}

function duration(seconds?: number): string | null {
  if (!seconds) return null
  const m = Math.floor(seconds / 60)
  const s = seconds % 60
  return `${m}m ${s.toString().padStart(2, '0')}s`
}

/**
 * A lobby that never really started (Riot: "Abort_TooFewPlayers" when someone
 * didn't load in). Riot puts everyone on one team with no winner. Games stored
 * before the end result was recorded fall back to "nobody won".
 */
function isAborted(g: PartyGame): boolean {
  if (g.endResult) return g.endResult.startsWith('Abort')
  return g.participants.length > 0 && !g.participants.some(p => p.win || p.subteam)
}

function ordinal(n: number): string {
  const tens = n % 100
  const suffix = tens >= 11 && tens <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'
  return `${n}${suffix}`
}

const RARITY_RING: Record<AugmentRarity, string> = {
  silver: 'ring-zinc-400',
  gold: 'ring-amber-400',
  prismatic: 'ring-fuchsia-400',
  other: 'ring-border',
}

const RARITY_TEXT: Record<AugmentRarity, string> = {
  silver: 'text-zinc-300',
  gold: 'text-amber-300',
  prismatic: 'text-fuchsia-300',
  other: 'text-zinc-200',
}

function ItemTip({ id, item }: { id: number; item?: LoadoutAsset }) {
  return (
    <>
      <div className="mb-1 text-sm font-semibold text-amber-100">{item?.name ?? `Item ${id}`}</div>
      {item?.description ? <LeagueText text={item.description} /> : <span className="text-zinc-400">No description available.</span>}
    </>
  )
}

function AugmentTip({ id, augment }: { id: number; augment?: LoadoutCatalog['augments'][number] }) {
  const rarity = augment?.rarity ?? 'other'
  return (
    <>
      <div className="mb-1 flex items-baseline justify-between gap-2">
        <span className={cn('text-sm font-semibold', RARITY_TEXT[rarity])}>{augment?.name ?? `Augment ${id}`}</span>
        {rarity !== 'other' && <span className="text-[0.65rem] tracking-wide text-zinc-400 uppercase">{rarity}</span>}
      </div>
      {augment?.description ? <LeagueText text={augment.description} /> : <span className="text-zinc-400">No description available.</span>}
    </>
  )
}

function Icon({ src, label, className }: { src?: string | null; label: string; className?: string }) {
  const [broken, setBroken] = useState(false)
  if (!src || broken) {
    return (
      <span className={cn('inline-flex items-center justify-center bg-muted text-[0.6rem] font-semibold text-muted-foreground', className)}>
        {label.slice(0, 1)}
      </span>
    )
  }
  return <img src={src} alt={label} loading="lazy" onError={() => setBroken(true)} className={className} />
}

/** What a player finished with: items, then augments ringed by rarity. */
function Loadout({ player: p, catalog }: { player: GameParticipant; catalog: LoadoutCatalog | null }) {
  if (p.items.length === 0 && p.augments.length === 0) return null
  return (
    <div className="flex flex-wrap items-center justify-end gap-0.5">
      {p.items.map((id, i) => {
        const item = catalog?.items[id]
        return (
          <HoverCard key={`i${i}`} content={<ItemTip id={id} item={item} />}>
            <Icon src={item?.iconUrl} label={item?.name ?? `Item ${id}`} className="size-5 rounded-sm" />
          </HoverCard>
        )
      })}
      {p.items.length > 0 && p.augments.length > 0 && <span className="mx-1 h-4 w-px bg-border" />}
      {p.augments.map((id, i) => {
        const augment = catalog?.augments[id]
        return (
          <HoverCard key={`a${i}`} content={<AugmentTip id={id} augment={augment} />}>
            {/* Augment icons are white line art on transparent; the dark backing
                keeps them visible on the light theme, as the game shows them. */}
            <Icon
              src={augment?.iconUrl} label={augment?.name ?? `Augment ${id}`}
              className={cn('size-5 rounded-full bg-zinc-800 p-0.5 ring-1', RARITY_RING[augment?.rarity ?? 'other'])}
            />
          </HoverCard>
        )
      })}
    </div>
  )
}

function ChampionIcon({ player: p, catalog, className }: { player: GameParticipant; catalog: LoadoutCatalog | null; className?: string }) {
  const name = p.championName || `Champion ${p.championId}`
  return (
    <HoverCard content={<><div className="text-sm font-semibold text-amber-100">{name}</div><div className="text-zinc-400">{p.riotId || 'Unknown player'}</div></>}>
      <Icon src={championIconUrl(catalog, p.championName)} label={name} className={cn('size-6 rounded', className)} />
    </HoverCard>
  )
}

/** "Won" / "Lost" for a team, or "1st" … "8th" for an Arena pair; null for a lobby. */
function resultOf(players: GameParticipant[], result?: 'win' | 'placement'): { text: string; good: boolean } | null {
  if (result === 'win') {
    const won = players[0]?.win
    return won == null ? null : { text: won ? 'Won' : 'Lost', good: won }
  }
  if (result === 'placement') {
    const placement = players.find(p => p.placement)?.placement
    return placement == null ? null : { text: ordinal(placement), good: placement === 1 }
  }
  return null
}

function Result({ players, result, className }: { players: GameParticipant[]; result?: 'win' | 'placement'; className?: string }) {
  const r = resultOf(players, result)
  if (!r) return null
  return <span className={cn('text-xs tabular-nums', r.good ? 'font-semibold text-success' : 'text-muted-foreground', className)}>{r.text}</span>
}

/** Arena-style games: one group per subteam, best placement first. */
function subteams(players: GameParticipant[]): GameParticipant[][] {
  const groups = new Map<number, GameParticipant[]>()
  for (const p of players) groups.set(p.subteam ?? 0, [...(groups.get(p.subteam ?? 0) ?? []), p])
  const rank = (group: GameParticipant[]) => group.find(p => p.placement)?.placement ?? Infinity
  return [...groups.entries()].sort(([a, x], [b, y]) => rank(x) - rank(y) || a - b).map(([, group]) => group)
}

interface TeamGroup { key: string; title: string | null; players: GameParticipant[]; result?: 'win' | 'placement' }

function teamGroups(players: GameParticipant[], aborted: boolean): TeamGroup[] {
  if (aborted) return [{ key: 'lobby', title: null, players }]
  if (players.some(p => p.subteam)) {
    return subteams(players).map(group => ({ key: group[0]!.puuid, title: null, players: group, result: 'placement' as const }))
  }
  return [
    { key: 'blue', title: 'Blue', players: players.filter(p => p.teamId === 100), result: 'win' as const },
    { key: 'red', title: 'Red', players: players.filter(p => p.teamId === 200), result: 'win' as const },
    { key: 'other', title: null, players: players.filter(p => p.teamId !== 100 && p.teamId !== 200) },
  ].filter(g => g.players.length > 0)
}

/** Collapsed view: each side's result and portraits on one line. */
function Summary({ groups, catalog }: { groups: TeamGroup[]; catalog: LoadoutCatalog | null }) {
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
      {groups.map(g => (
        <div key={g.key} className="flex items-center gap-2">
          <Result players={g.players} result={g.result} className="min-w-6" />
          <div className="flex gap-0.5">
            {g.players.map(p => <ChampionIcon key={p.puuid} player={p} catalog={catalog} />)}
          </div>
        </div>
      ))}
    </div>
  )
}

/** One player: who played, as what, and what they finished with. */
function PlayerRow({ player: p, catalog }: { player: GameParticipant; catalog: LoadoutCatalog | null }) {
  const [name, tag] = (p.riotId || 'Unknown player').split('#')
  return (
    <li className="flex items-center gap-2.5 py-1">
      <ChampionIcon player={p} catalog={catalog} className="size-8" />
      <div className="min-w-0 flex-1 leading-tight">
        <div className="truncate text-sm font-medium" title={p.riotId}>
          {name}{tag && <span className="font-normal text-muted-foreground">#{tag}</span>}
        </div>
        <div className="truncate text-xs text-muted-foreground">{p.championName || `Champion ${p.championId}`}</div>
      </div>
      <Loadout player={p} catalog={catalog} />
    </li>
  )
}

/** Expanded view: a column per team (League) or a block per pair (Arena). */
function Teams({ groups, catalog }: { groups: TeamGroup[]; catalog: LoadoutCatalog | null }) {
  const arena = groups.some(g => g.result === 'placement')
  return (
    <div className={cn('grid gap-x-8 gap-y-4', arena || groups.length > 1 ? 'lg:grid-cols-2' : '')}>
      {groups.map(g => (
        <div key={g.key} className="min-w-0">
          {(g.title || g.result) && (
            <div className="mb-1 flex items-baseline gap-2 border-b pb-1 text-xs">
              {g.title && <span className="font-medium">{g.title}</span>}
              <Result players={g.players} result={g.result} />
            </div>
          )}
          <ul className={cn(g.key === 'lobby' && 'grid gap-x-8 sm:grid-cols-2 lg:grid-cols-3')}>{g.players.map(p => <PlayerRow key={p.puuid} player={p} catalog={catalog} />)}</ul>
        </div>
      ))}
    </div>
  )
}

function GameRow({ game: g, catalog }: { game: PartyGame; catalog: LoadoutCatalog | null }) {
  const [expanded, setExpanded] = useState(false)
  const aborted = isAborted(g)
  const groups = teamGroups(g.participants, aborted)
  const hasPlayers = g.participants.length > 0
  const title = queueLabel(g.queueId) ?? 'League game'
  const dur = duration(g.gameDuration)
  const when = <span title={'Reported ' + fmtAbs(g.reportedAt)}>{relTime(Date.now() - g.reportedAt)} ago</span>

  const state = g.status === 'failed'
    ? <span>{g.error ? `Couldn’t load: ${g.error}` : 'Not in Riot’s match history'}</span>
    : !hasPlayers
      ? <span>Waiting for Riot to report the result</span>
      : aborted
        ? <span title={g.endResult ?? undefined}>Aborted{dur ? ' after ' + dur : ''}</span>
        : dur && <span>{dur}</span>

  return (
    <div>
      <div
        onClick={hasPlayers ? () => setExpanded(e => !e) : undefined}
        className={cn('group flex w-full items-center gap-3 px-4 py-3', hasPlayers && 'cursor-pointer transition-colors hover:bg-accent/40')}
      >
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-baseline gap-x-2 text-sm">
            <span className="font-medium">{title}</span>
            <span className="text-xs text-muted-foreground">{state}{state && ' · '}{when}</span>
          </div>
          {hasPlayers && !expanded && <Summary groups={groups} catalog={catalog} />}
        </div>
        {hasPlayers && (
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={expanded ? 'Hide players' : 'Show players'}
            onClick={e => { e.stopPropagation(); setExpanded(x => !x) }}
            className="rounded-sm text-muted-foreground/50 outline-none group-hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronRight className={cn('size-4 transition-transform', expanded && 'rotate-90')} />
          </button>
        )}
      </div>
      {expanded && (
        <div className="space-y-3 px-4 pb-4">
          <Teams groups={groups} catalog={catalog} />
          <div className="flex justify-end text-xs"><CopyId id={g.matchId} label="Match ID" /></div>
        </div>
      )}
    </div>
  )
}

/** Renders the League games reported for a party session. */
export function GameList({ games }: { games: PartyGame[] }) {
  const catalog = useLoadoutCatalog(games.some(g => g.participants.length > 0))
  if (games.length === 0) {
    return (
      <EmptyState icon={<Gamepad2 />} title="No games reported">
        When a party member runs the desktop client and starts a League game, it shows up here.
      </EmptyState>
    )
  }
  return (
    <Card className="gap-0 overflow-hidden py-0">
      <div className="divide-y">
        {games.map(g => <GameRow key={g.id} game={g} catalog={catalog} />)}
      </div>
    </Card>
  )
}
