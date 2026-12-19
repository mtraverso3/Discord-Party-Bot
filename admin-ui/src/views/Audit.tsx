import { ChevronRight, RefreshCw, ScrollText, Search } from 'lucide-react'
import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react'
import { api, guildId } from '../api'
import { useLoad } from '../lib/useLoad'
import { fmtAbs, relTime } from '../lib/time'
import type { AuditChange, AuditEntry, AuditRef, Party } from '../types'
import { EmptyState, ErrorNote, PageSkeleton } from '../components/common'
import { Avatar } from '../components/Avatar'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { Card } from '../components/ui/card'
import { Input } from '../components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table'
import { cn } from '@/lib/utils'

const PAGE = 100

// Discord-identity admins are recorded with a synthetic "<discordId>@…" email
// (the OIDC provider has no real address). Surface those as the member's name.
const DISCORD_ID_RE = /^(\d{15,21})@/

// relTime returns "just now" for sub-minute gaps, so don't append " ago" to it.
function whenLabel(ts: number): string {
  const rel = relTime(Date.now() - ts)
  return rel === 'just now' ? rel : rel + ' ago'
}

function discordIdOf(email?: string): string | null {
  const m = email?.match(DISCORD_ID_RE)
  return m ? m[1]! : null
}

// ── Kinds (for the type filter) ──────────────────────────────────────────────

type Kind = 'party' | 'template' | 'settings' | 'permission' | 'admin' | 'user' | 'rules' | 'other'

const KIND_LABEL: Record<Kind, string> = {
  party: 'Parties',
  template: 'Templates',
  settings: 'Settings',
  permission: 'Permissions',
  admin: 'Admins',
  user: 'Members',
  rules: 'Rules check',
  other: 'Other',
}

function kindOf(entry: AuditEntry): Kind {
  const key = entry.action?.split('.')[0] ?? entry.path.split('/').filter(Boolean)[0] ?? ''
  if (key === 'party' || key === 'parties' || key === 'clear') return 'party'
  if (key === 'template' || key === 'templates') return 'template'
  if (key === 'settings') return 'settings'
  if (key === 'permission' || key === 'permissions') return 'permission'
  if (key === 'admin' || key === 'admins') return 'admin'
  if (key === 'user' || key === 'users') return 'user'
  if (key === 'rules') return 'rules'
  return 'other'
}

// ── Old entries (method + path only) ─────────────────────────────────────────

// The Discord user IDs an old entry references, so we can resolve them to
// names: the acting admin (synthetic email) and any admin add/remove target.
function referencedIds(entry: AuditEntry): string[] {
  const ids: string[] = []
  const actor = entry.actorId ?? discordIdOf(entry.email)
  if (actor && !entry.actorName) ids.push(actor)
  if (!entry.summary) {
    const target = entry.path.match(/^\/admins\/(\d{15,21})$/)
    if (target) ids.push(target[1]!)
  }
  return ids
}

function legacyAction(entry: AuditEntry, name: (id: string) => string): string {
  const parts = entry.path.split('/').filter(Boolean)
  const m = entry.method
  const [p0, p1, p2, p3] = parts

  if (p0 === 'clear') return 'Cleared all parties'
  if (p0 === 'admins' && !p1) return 'Added a dashboard admin'
  if (p0 === 'admins' && p1) return 'Removed dashboard admin ' + name(p1)
  if (p0 === 'settings') return 'Updated guild settings'
  if (p0 === 'templates' && !p1) return 'Created a party template'
  if (p0 === 'templates' && p1) {
    if (p2 === 'apply') return 'Created a party from template ' + p1
    if (!p2) return (m === 'DELETE' ? 'Deleted' : 'Edited') + ' party template ' + p1
  }
  if (p0 === 'parties' && !p1) return 'Created a party'
  if (p0 === 'parties' && p1) {
    if (!p2) return (m === 'DELETE' ? 'Disbanded' : 'Edited') + ' party ' + p1
    if (p2 === 'close') return 'Closed party ' + p1
    if (p2 === 'open') return 'Opened party ' + p1
    if (p2 === 'bump') return 'Bumped embed for party ' + p1
    if (p2 === 'banlist') return 'Updated banlist for party ' + p1
    if (p2 === 'members' && !p3) return 'Added a member to party ' + p1
    if (p2 === 'members' && p3) {
      if (parts[4] === 'approve') return `Approved ${p3} into party ${p1}`
      if (parts[4] === 'promote') return `Promoted ${p3} in party ${p1}`
      return `Removed ${p3} from party ${p1}`
    }
    if (p2 === 'queue' && p3) {
      if (parts[4] === 'move') return `Reordered ${p3} in queue of party ${p1}`
      return `Denied ${p3} from queue of party ${p1}`
    }
  }
  if (p0 === 'users' && p1) {
    if (p2 === 'profile') return 'Edited IGN profile of ' + p1
    if (p2 === 'unstick') return 'Cleared stale party mapping of ' + p1
  }
  return m + ' ' + entry.path
}

// ── Links ─────────────────────────────────────────────────────────────────────

/**
 * Where a reference leads. A party goes to its live page while that same
 * party is still running (IDs are reused, so it must predate the entry), and
 * to its history session otherwise.
 */
function hrefOf(ref: AuditRef, entry: AuditEntry, live: Map<string, Party>): string | null {
  switch (ref.type) {
    case 'party': {
      const p = live.get(ref.id)
      if (p && p.createdAt <= entry.ts) return '#/parties/' + encodeURIComponent(ref.id)
      return ref.historyId != null ? '#/history/' + ref.historyId : null
    }
    case 'user': return '#/users/' + encodeURIComponent(ref.id)
    case 'template': return '#/templates'
    case 'settings': return '#/settings'
    case 'rules': return '#/rules'
    case 'admin': return '#/permissions'
    case 'permission': return '#/permissions'
    case 'channel': return guildId ? `https://discord.com/channels/${guildId}/${ref.id}` : null
    default: return null
  }
}

function refsOf(entry: AuditEntry): AuditRef[] {
  return [...(entry.target ? [entry.target] : []), ...(entry.details?.refs ?? [])]
}

function Ref({ href, children }: { href: string | null; children: ReactNode }) {
  if (!href) return <>{children}</>
  const external = href.startsWith('http')
  return (
    <a
      href={href}
      className="font-medium underline decoration-muted-foreground/40 underline-offset-2 hover:decoration-foreground"
      {...(external ? { target: '_blank', rel: 'noreferrer' } : {})}
      onClick={e => e.stopPropagation()}
    >
      {children}
    </a>
  )
}

/**
 * The entry's sentence with each name it mentions turned into a link. Names
 * were written into the summary when the action happened, so we look for them
 * there; quoted names ("Friday ARAM") are matched with their quotes.
 */
function LinkedSummary({ entry, live }: { entry: AuditEntry; live: Map<string, Party> }) {
  const text = entry.summary!
  const links: { needle: string; href: string }[] = []
  for (const ref of refsOf(entry)) {
    const href = hrefOf(ref, entry, live)
    if (!href) continue
    const name = ref.label || ref.id
    for (const needle of [`"${name}"`, name]) {
      if (needle && text.includes(needle)) { links.push({ needle, href }); break }
    }
  }
  if (links.length === 0) return <>{text}</>

  // Longest first, so "Friday ARAM 2" wins over "Friday ARAM".
  links.sort((a, b) => b.needle.length - a.needle.length)
  const out: ReactNode[] = []
  let rest = text
  let key = 0
  while (rest) {
    let best: { at: number; needle: string; href: string } | null = null
    for (const l of links) {
      const at = rest.indexOf(l.needle)
      if (at >= 0 && (!best || at < best.at)) best = { at, ...l }
    }
    if (!best) { out.push(rest); break }
    if (best.at > 0) out.push(rest.slice(0, best.at))
    out.push(<Ref key={key++} href={best.href}>{best.needle}</Ref>)
    rest = rest.slice(best.at + best.needle.length)
  }
  return <>{out}</>
}

// ── Details ──────────────────────────────────────────────────────────────────

const FIELD_LABEL: Record<string, string> = {
  name: 'Name',
  label: 'Label',
  description: 'Description',
  maxSize: 'Player cap',
  game: 'Game',
  voiceChannelId: 'Voice channel',
  channelId: 'Channel',
  rulesRequired: 'Rules check',
  banlist: 'Banlist',
  hostMode: 'Host mode',
  isDefault: 'Default template',
  maxParties: 'Max parties',
  defaultCap: 'Default cap',
  customGames: 'Custom games',
  disabledGames: 'Disabled games',
  clientInviters: 'Desktop client inviters',
  partyBumpers: 'Party bumpers',
  claimPolicy: 'Claim policy',
  hostPolicy: 'Host policy',
  grants: 'Granted to',
  audience: 'Who has it',
  enabled: 'Rules check',
  defaultRequired: 'Rules check by default',
}

function fieldLabel(field: string): string {
  if (field.startsWith('ign:')) return field.slice(4) + ' IGN'
  return FIELD_LABEL[field] ?? field
}

/** Fields whose values are Discord user IDs, shown as names. */
const USER_LIST_FIELDS = new Set(['clientInviters', 'partyBumpers'])
const CHANNEL_FIELDS = new Set(['voiceChannelId', 'channelId'])

function Value({ v, field }: { v: unknown; field: string }) {
  if (v === null || v === undefined || v === '') return <span className="text-muted-foreground italic">none</span>
  if (typeof v === 'boolean') return <>{v ? 'On' : 'Off'}</>
  if (CHANNEL_FIELDS.has(field) && typeof v === 'string' && guildId) {
    return <Ref href={`https://discord.com/channels/${guildId}/${v}`}>#{v}</Ref>
  }
  const s = typeof v === 'string' ? v : JSON.stringify(v)
  return <span className="break-words">{s.length > 300 ? s.slice(0, 299) + '…' : s}</span>
}

function ChangeRow({ c, name }: { c: AuditChange; name: (id: string) => string }) {
  const show = (x: string) => (USER_LIST_FIELDS.has(c.field) ? name(x) : x)
  return (
    <li className="flex flex-wrap gap-x-2">
      <span className="text-muted-foreground">{fieldLabel(c.field)}:</span>
      {c.added || c.removed ? (
        <span className="flex flex-wrap gap-x-2">
          {c.added?.map(x => <span key={'+' + x} className="text-success">+{show(x)}</span>)}
          {c.removed?.map(x => <span key={'-' + x} className="text-destructive">−{show(x)}</span>)}
        </span>
      ) : (
        <span><Value v={c.from} field={c.field} /> → <Value v={c.to} field={c.field} /></span>
      )}
    </li>
  )
}

function hasDetails(entry: AuditEntry): boolean {
  const d = entry.details
  return !!(d && (d.changes?.length || d.reason || (d.refs?.length ?? 0) > 1 || entry.action === 'party.clear'))
}

function Details({ entry, live, name }: { entry: AuditEntry; live: Map<string, Party>; name: (id: string) => string }) {
  const d = entry.details ?? {}
  const parties = entry.action === 'party.clear' ? (d.refs ?? []).filter(r => r.type === 'party') : []
  return (
    <div className="space-y-2 text-sm">
      {d.reason && <p><span className="text-muted-foreground">Reason:</span> {d.reason}</p>}
      {d.changes && d.changes.length > 0 && (
        <ul className="space-y-1">{d.changes.map((c, i) => <ChangeRow key={i} c={c} name={name} />)}</ul>
      )}
      {parties.length > 0 && (
        <p>
          <span className="text-muted-foreground">Parties: </span>
          {parties.map((r, i) => (
            <Fragment key={r.id + i}>
              {i > 0 && ', '}
              <Ref href={hrefOf(r, entry, live)}>{r.label || r.id}</Ref>
            </Fragment>
          ))}
        </p>
      )}
      {d.truncated === true && <p className="text-muted-foreground">The full change was too large to keep.</p>}
      <p className="font-mono text-xs text-muted-foreground">{entry.source === 'discord' ? entry.path : `${entry.method} ${entry.path}`}</p>
    </div>
  )
}

// ── Page ─────────────────────────────────────────────────────────────────────

const METHOD_TONE: Record<string, string> = {
  POST: 'bg-primary/10 text-primary',
  PATCH: 'bg-warning-muted text-warning',
  DELETE: 'bg-danger-muted text-destructive',
}

export function Audit() {
  const { data: first, error, reload } = useLoad(() => api<AuditEntry[]>(`/log?limit=${PAGE}`))
  const { data: partyList } = useLoad(() => api<Party[]>('/parties'))
  const [older, setOlder] = useState<AuditEntry[]>([])
  const [more, setMore] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [names, setNames] = useState<Record<string, string>>({})
  const [query, setQuery] = useState('')
  const [source, setSource] = useState<'all' | 'dashboard' | 'discord'>('all')
  const [kind, setKind] = useState<'all' | Kind>('all')
  const [open, setOpen] = useState<Set<number>>(new Set())
  const [refreshing, setRefreshing] = useState(false)

  const log = useMemo(() => (first ? [...first, ...older] : null), [first, older])
  const live = useMemo(() => new Map((partyList ?? []).map(p => [p.id, p])), [partyList])

  useEffect(() => {
    if (first) { setOlder([]); setMore(first.length >= PAGE) }
  }, [first])

  // Resolve every Discord ID we only have as an ID (acting admins on older
  // entries, admin add/remove targets, and user IDs in settings diffs).
  useEffect(() => {
    if (!log) return
    const ids = new Set(log.flatMap(referencedIds))
    for (const e of log) {
      for (const c of e.details?.changes ?? []) {
        if (USER_LIST_FIELDS.has(c.field)) for (const id of [...(c.added ?? []), ...(c.removed ?? [])]) ids.add(id)
      }
    }
    const missing = [...ids].filter(id => !names[id]).slice(0, 100)
    if (missing.length === 0) return
    api<Record<string, string>>('/members/resolve?ids=' + encodeURIComponent(missing.join(',')))
      .then(map => setNames(n => ({ ...n, ...(map || {}) })))
      .catch(() => { /* fall back to the raw ID */ })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [log])

  const name = (id: string): string => names[id] || id
  const adminLabel = (entry: AuditEntry): string => {
    if (entry.actorName) return entry.actorName
    const id = entry.actorId ?? discordIdOf(entry.email)
    if (id) return name(id)
    return entry.email || '—'
  }

  const loadOlder = async () => {
    const last = log?.at(-1)
    if (!last?.id) { setMore(false); return }
    setLoadingMore(true)
    try {
      const page = await api<AuditEntry[]>(`/log?limit=${PAGE}&before=${last.id}`)
      setOlder(o => [...o, ...page])
      if (page.length < PAGE) setMore(false)
    } finally {
      setLoadingMore(false)
    }
  }

  const toggle = (i: number) => setOpen(s => {
    const n = new Set(s)
    if (n.has(i)) n.delete(i)
    else n.add(i)
    return n
  })

  if (error) return <ErrorNote>Error: {error}</ErrorNote>
  if (!log) return <PageSkeleton rows={6} />
  if (log.length === 0) return <EmptyState icon={<ScrollText />} title="No admin actions recorded yet" />

  const q = query.trim().toLowerCase()
  const rows = log
    .map((entry, i) => ({
      entry,
      key: entry.id ?? -i - 1,
      admin: adminLabel(entry),
      text: entry.summary ?? legacyAction(entry, name),
      kind: kindOf(entry),
      src: entry.source ?? 'dashboard',
    }))
    .filter(r => source === 'all' || r.src === source)
    .filter(r => kind === 'all' || r.kind === kind)
    .filter(r => !q || r.admin.toLowerCase().includes(q) || r.text.toLowerCase().includes(q))

  const filtered = rows.length !== log.length

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-52 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input type="search" className="pl-8" placeholder="Filter by admin, name or action" value={query} onChange={e => setQuery(e.target.value)} />
        </div>
        <Select value={source} onValueChange={v => setSource(v as typeof source)}>
          <SelectTrigger className="w-40" aria-label="Where"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Everywhere</SelectItem>
            <SelectItem value="dashboard">Dashboard</SelectItem>
            <SelectItem value="discord">Discord</SelectItem>
          </SelectContent>
        </Select>
        <Select value={kind} onValueChange={v => setKind(v as typeof kind)}>
          <SelectTrigger className="w-40" aria-label="Type"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All types</SelectItem>
            {(Object.keys(KIND_LABEL) as Kind[]).map(k => <SelectItem key={k} value={k}>{KIND_LABEL[k]}</SelectItem>)}
          </SelectContent>
        </Select>
        <Button variant="outline" onClick={async () => { setRefreshing(true); await reload(); setRefreshing(false) }}>
          <RefreshCw className={cn(refreshing && 'animate-spin')} />Refresh
        </Button>
      </div>
      <Card className="gap-0 overflow-hidden py-0">
        <div className="border-b bg-muted/30 px-6 py-2.5 text-xs text-muted-foreground">
          {filtered
            ? `${rows.length} of ${log.length} loaded actions`
            : `${log.length} recorded action${log.length === 1 ? '' : 's'}${more ? ' loaded' : ''}`}
        </div>
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="w-36">When</TableHead>
              <TableHead className="w-56">Admin</TableHead>
              <TableHead>Action</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map(({ entry, key, admin, text, src }) => {
              const expandable = hasDetails(entry)
              const isOpen = open.has(key)
              return (
                <Fragment key={key}>
                  <TableRow
                    className={cn(expandable && 'cursor-pointer', isOpen && 'border-b-0')}
                    onClick={expandable ? () => toggle(key) : undefined}
                    aria-expanded={expandable ? isOpen : undefined}
                  >
                    <TableCell className="align-top whitespace-nowrap text-muted-foreground" title={fmtAbs(entry.ts)}>
                      {whenLabel(entry.ts)}
                    </TableCell>
                    <TableCell className="align-top whitespace-nowrap">
                      <span className="flex items-center gap-2">
                        <Avatar name={admin} className="size-6" />
                        <span className="max-w-36 truncate">{admin}</span>
                        {src === 'discord' && <Badge variant="outline" className="text-[0.65rem]">Discord</Badge>}
                      </span>
                    </TableCell>
                    <TableCell className="align-top whitespace-normal">
                      <span className="flex items-start gap-2">
                        {src === 'dashboard' && (
                          <Badge className={cn('mt-0.5 w-14 shrink-0 justify-center font-mono text-[0.65rem]', METHOD_TONE[entry.method])}>{entry.method}</Badge>
                        )}
                        <span className="flex-1">
                          {entry.summary ? <LinkedSummary entry={entry} live={live} /> : text}
                        </span>
                        {expandable && (
                          <ChevronRight className={cn('mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform', isOpen && 'rotate-90')} />
                        )}
                      </span>
                    </TableCell>
                  </TableRow>
                  {isOpen && (
                    <TableRow className="bg-muted/20 hover:bg-muted/20">
                      <TableCell />
                      <TableCell />
                      <TableCell className="whitespace-normal pb-4"><Details entry={entry} live={live} name={name} /></TableCell>
                    </TableRow>
                  )}
                </Fragment>
              )
            })}
            {rows.length === 0 && (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={3} className="py-10 text-center text-muted-foreground">No loaded actions match these filters.</TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
        {more && (
          <div className="border-t px-6 py-3 text-center">
            <Button variant="ghost" size="sm" busy={loadingMore} onClick={loadOlder}>Load older actions</Button>
          </div>
        )}
      </Card>
    </div>
  )
}
