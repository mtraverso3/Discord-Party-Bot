import { Check, Lock, Plus, Search, ShieldAlert, User, UserCheck, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { toast as sonner } from 'sonner'
import { api, isSnowflake } from '../api'
import { useToast } from '../components/Toast'
import { Avatar } from '../components/Avatar'
import { UserPicker } from '../components/UserPicker'
import { ErrorNote, Mono, PageSkeleton } from '../components/common'
import { Alert, AlertDescription } from '../components/ui/alert'
import { Button } from '../components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card'
import { Input } from '../components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '../components/ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../components/ui/select'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../components/ui/sheet'
import { cn } from '@/lib/utils'
import { useLoad } from '../lib/useLoad'
import type { Audience, Grant, MemberCheck, MemberHit, Permission, PermissionsResponse, Role } from '../types'
import { AdminsCard } from './Admins'

const AUDIENCE_LABEL: Record<Audience, string> = {
  everyone: 'Everyone',
  granted: 'Only those listed',
  members: 'Party members',
}

const roleColor = (color?: number) => (color ? `#${color.toString(16).padStart(6, '0')}` : undefined)
const grantKey = (g: Grant) => `${g.type}:${g.id}`

export function Permissions({ superAdmin }: { superAdmin: boolean }) {
  const { data, error, setData } = useLoad(() => api<PermissionsResponse>('/permissions'))
  const [roles, setRoles] = useState<Role[]>([])
  const [checking, setChecking] = useState(false)

  useEffect(() => {
    api<Role[]>('/roles').then(setRoles).catch(() => { /* the page says roles are unavailable */ })
  }, [])

  const groups = useMemo(() => [...new Set((data?.permissions ?? []).map(p => p.group))], [data])

  if (error) return <ErrorNote>Error: {error}</ErrorNote>
  if (!data) return <PageSkeleton rows={4} />

  const onSaved = (p: Permission) =>
    setData(d => d && { ...d, permissions: d.permissions.map(x => (x.key === p.key ? p : x)) })

  return (
    <div className="max-w-4xl space-y-4">
      <div className="flex justify-end">
        <Button variant="outline" onClick={() => setChecking(true)}><UserCheck />Check a member</Button>
      </div>

      <AdminsCard superAdmin={superAdmin} />

      {!data.rolesAvailable && (
        <Alert variant="destructive">
          <ShieldAlert />
          <AlertDescription>Couldn't load this server's roles from Discord, so role names may be missing. Member grants still work.</AlertDescription>
        </Alert>
      )}

      {groups.map(group => (
        <Card key={group} className="gap-0 pb-0">
          <CardHeader className="pb-4">
            <CardTitle>{group}</CardTitle>
          </CardHeader>
          <CardContent className="divide-y border-t p-0">
            {data.permissions.filter(p => p.group === group).map(p => (
              <PermissionRow key={p.key} perm={p} roles={roles} discordPerms={data.discordPerms} onSaved={onSaved} />
            ))}
          </CardContent>
        </Card>
      ))}

      <CheckMemberSheet open={checking} onOpenChange={setChecking} />
    </div>
  )
}

// ── One permission ───────────────────────────────────────────────────────────

function PermissionRow({ perm, roles, discordPerms, onSaved }: {
  perm: Permission
  roles: Role[]
  discordPerms: { id: string; label: string }[]
  onSaved: (p: Permission) => void
}) {
  const toast = useToast()
  const [saving, setSaving] = useState(false)

  const save = async (next: { audience: Audience; grants: Grant[] }, undoable = true) => {
    const previous = { audience: perm.audience, grants: perm.grants }
    setSaving(true)
    try {
      const saved = await api<Permission>(`/permissions/${perm.key}`, {
        method: 'PATCH',
        body: JSON.stringify({ audience: next.audience, grants: next.grants.map(({ type, id }) => ({ type, id })) }),
      })
      onSaved(saved)
      if (undoable) {
        sonner.success(`${perm.label} saved`, {
          duration: 5000,
          action: { label: 'Undo', onClick: () => { void save(previous, false) } },
        })
      }
    } catch (e) {
      toast((e as Error).message, 'err')
    } finally {
      setSaving(false)
    }
  }

  const everyone = perm.audience === 'everyone'
  const add = (g: Grant) => save({ audience: perm.audience, grants: [...perm.grants, g] })
  const remove = (g: Grant) => save({ audience: perm.audience, grants: perm.grants.filter(x => grantKey(x) !== grantKey(g)) })

  return (
    <div className={cn('space-y-3 px-6 py-4', saving && 'opacity-70')}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="font-medium">{perm.label}</div>
          <p className="text-sm text-muted-foreground">{perm.description}</p>
          {perm.impliedBy.length > 0 && (
            <p className="mt-0.5 text-xs text-muted-foreground">Anyone with {perm.impliedBy.join(' or ')} has this too.</p>
          )}
        </div>
        {perm.audiences.length > 1 && (
          <Select value={perm.audience} onValueChange={v => save({ audience: v as Audience, grants: perm.grants })} disabled={saving}>
            <SelectTrigger className="w-full shrink-0 sm:w-48" aria-label={`Who has ${perm.label}`}><SelectValue /></SelectTrigger>
            <SelectContent>
              {perm.audiences.map(a => <SelectItem key={a} value={a}>{AUDIENCE_LABEL[a]}</SelectItem>)}
            </SelectContent>
          </Select>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {perm.implicit && (
          <Chip muted title="Always has it; can't be removed"><Lock className="size-3" />{perm.implicit}</Chip>
        )}
        <div className={cn('contents', everyone && '[&>*]:opacity-50')}>
          {perm.grants.map(g => <GrantChip key={grantKey(g)} grant={g} onRemove={() => remove(g)} disabled={saving} />)}
        </div>
        <GrantPicker
          roles={roles}
          discordPerms={discordPerms}
          taken={new Set(perm.grants.map(grantKey))}
          onPick={add}
          disabled={saving}
        />
      </div>
      {everyone && perm.grants.length > 0 && (
        <p className="text-xs text-muted-foreground">Everyone has this. The list below applies if you switch back.</p>
      )}
      {perm.audience === 'members' && (
        <p className="text-xs text-muted-foreground">Members and queued players of the party, plus anyone listed.</p>
      )}
    </div>
  )
}

function Chip({ children, muted, dashed, title, className }: {
  children: React.ReactNode; muted?: boolean; dashed?: boolean; title?: string; className?: string
}) {
  return (
    <span
      title={title}
      className={cn(
        'inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium',
        muted && 'border-transparent bg-muted text-muted-foreground',
        dashed && 'border-dashed',
        className,
      )}
    >
      {children}
    </span>
  )
}

function GrantChip({ grant, onRemove, disabled }: { grant: Grant; onRemove: () => void; disabled?: boolean }) {
  const label = grant.type === 'role'
    ? (grant.missing ? 'Deleted role' : `@${grant.name ?? grant.id}`)
    : grant.name ?? grant.id
  const title = grant.type === 'role' ? 'Discord role' : grant.type === 'user' ? `Member ${grant.id}` : 'Members with this Discord permission'
  return (
    <Chip dashed={grant.type === 'discord_perm'} title={title} className={cn(grant.missing && 'line-through text-muted-foreground')}>
      {grant.type === 'role' && (
        <span className="size-2.5 rounded-full bg-muted-foreground/40" style={{ backgroundColor: roleColor(grant.color) }} />
      )}
      {grant.type === 'user' && <User className="size-3 text-muted-foreground" />}
      {label}
      <button
        type="button"
        className="-mr-1 rounded-full p-0.5 text-muted-foreground hover:bg-muted hover:text-destructive disabled:opacity-50"
        aria-label={`Remove ${label}`}
        onClick={onRemove}
        disabled={disabled}
      >
        <X className="size-3" />
      </button>
    </Chip>
  )
}

// ── Adding a role, member or Discord permission ─────────────────────────────

function GrantPicker({ roles, discordPerms, taken, onPick, disabled }: {
  roles: Role[]
  discordPerms: { id: string; label: string }[]
  taken: Set<string>
  onPick: (g: Grant) => void
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [members, setMembers] = useState<MemberHit[]>([])
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const latest = useRef('')

  const q = query.trim()
  const rolesOnly = q.startsWith('@')
  const needle = (rolesOnly ? q.slice(1) : q).toLowerCase()

  useEffect(() => {
    latest.current = q
    clearTimeout(timer.current)
    if (rolesOnly || needle.length < 2 || isSnowflake(q)) { setMembers([]); return }
    timer.current = setTimeout(async () => {
      const hits = await api<MemberHit[]>('/members?q=' + encodeURIComponent(q)).catch(() => [])
      if (latest.current === q) setMembers(hits)
    }, 300)
  }, [q, needle, rolesOnly])

  const pick = (g: Grant) => {
    onPick(g)
    setOpen(false)
    setQuery('')
    setMembers([])
  }

  const roleHits = roles
    .filter(r => !taken.has(`role:${r.id}`) && r.name.toLowerCase().includes(needle))
    .slice(0, 8)
  const memberHits = rolesOnly ? [] : members.filter(m => !taken.has(`user:${m.id}`)).slice(0, 8)
  const permHits = rolesOnly ? [] : discordPerms.filter(p => !taken.has(`discord_perm:${p.id}`) && p.label.toLowerCase().includes(needle))
  const pasted = !rolesOnly && isSnowflake(q) && !taken.has(`user:${q}`) ? q : null
  const first: Grant | null = roleHits[0] ? { type: 'role', id: roleHits[0].id, name: roleHits[0].name, color: roleHits[0].color }
    : memberHits[0] ? { type: 'user', id: memberHits[0].id, name: memberHits[0].displayName }
      : pasted ? { type: 'user', id: pasted } : null

  return (
    <Popover open={open} onOpenChange={o => { setOpen(o); if (!o) setQuery('') }}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="sm" className="h-7 rounded-full px-2.5 text-xs" disabled={disabled}>
          <Plus />Add
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 p-0">
        <div className="relative border-b">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            autoFocus
            className="rounded-none border-0 pl-8 shadow-none focus-visible:ring-0"
            placeholder="Role, member, or paste a user ID"
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && first) { e.preventDefault(); pick(first) } }}
          />
        </div>
        <div className="max-h-72 overflow-y-auto p-1 text-sm">
          {roleHits.length > 0 && <PickerHeading>Roles</PickerHeading>}
          {roleHits.map(r => (
            <PickerItem key={r.id} onClick={() => pick({ type: 'role', id: r.id, name: r.name, color: r.color })}>
              <span className="size-2.5 shrink-0 rounded-full bg-muted-foreground/40" style={{ backgroundColor: roleColor(r.color) }} />
              <span className="flex-1 truncate">@{r.name}</span>
              {r.managed && <span className="text-xs text-muted-foreground">bot role</span>}
            </PickerItem>
          ))}
          {(memberHits.length > 0 || pasted) && <PickerHeading>Members</PickerHeading>}
          {memberHits.map(m => (
            <PickerItem key={m.id} onClick={() => pick({ type: 'user', id: m.id, name: m.displayName })}>
              <Avatar name={m.displayName} className="size-5" />
              <span className="flex-1 truncate">{m.displayName}</span>
              <span className="truncate text-xs text-muted-foreground">@{m.username}</span>
            </PickerItem>
          ))}
          {pasted && (
            <PickerItem onClick={() => pick({ type: 'user', id: pasted })}>
              <User className="size-4 text-muted-foreground" />
              <span className="flex-1">User ID <Mono>{pasted}</Mono></span>
            </PickerItem>
          )}
          {permHits.length > 0 && <PickerHeading>Discord permissions</PickerHeading>}
          {permHits.map(p => (
            <PickerItem key={p.id} onClick={() => pick({ type: 'discord_perm', id: p.id, name: p.label })}>
              <ShieldAlert className="size-4 text-muted-foreground" />
              <span className="flex-1">Members with {p.label}</span>
            </PickerItem>
          ))}
          {!first && permHits.length === 0 && (
            <p className="px-2 py-3 text-center text-muted-foreground">
              {needle.length < 2 && !rolesOnly ? 'Type to search members. Start with @ for roles only.' : 'Nothing matches.'}
            </p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

function PickerHeading({ children }: { children: React.ReactNode }) {
  return <div className="px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground">{children}</div>
}

function PickerItem({ children, onClick }: { children: React.ReactNode; onClick: () => void }) {
  return (
    <button type="button" className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left outline-none hover:bg-accent focus-visible:bg-accent" onClick={onClick}>
      {children}
    </button>
  )
}

// ── Check a member ──────────────────────────────────────────────────────────

function CheckMemberSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const [result, setResult] = useState<MemberCheck | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  const check = async (userId: string) => {
    setLoading(true)
    setError(null)
    try {
      setResult(await api<MemberCheck>('/permissions/check?user=' + encodeURIComponent(userId)))
    } catch (e) {
      setError((e as Error).message)
      setResult(null)
    } finally {
      setLoading(false)
    }
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader>
          <SheetTitle>Check a member</SheetTitle>
          <SheetDescription>See what someone can do on this server, and why.</SheetDescription>
        </SheetHeader>
        <div className="space-y-4 px-4 pb-6">
          <UserPicker placeholder="Search a member or paste a user ID" onPick={u => check(u.id)} />
          {loading && <PageSkeleton rows={3} />}
          {error && <ErrorNote>{error}</ErrorNote>}
          {result && !loading && (
            <>
              <div className="flex items-center gap-3">
                <Avatar name={result.name ?? result.userId} />
                <div className="min-w-0">
                  <div className="font-medium">{result.name ?? 'Unknown member'}</div>
                  <Mono>{result.userId}</Mono>
                </div>
              </div>
              {result.rolesKnown ? (
                result.roles.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {result.roles.map(r => <Chip key={r.id} muted>@{r.name}</Chip>)}
                  </div>
                )
              ) : (
                <p className="text-sm text-muted-foreground">Couldn't read their roles from Discord, so only grants by name are shown.</p>
              )}
              <ul className="divide-y rounded-lg border">
                {result.results.map(r => (
                  <li key={r.key} className="flex items-center gap-3 px-3 py-2 text-sm">
                    {r.allowed
                      ? <Check className="size-4 shrink-0 text-success" aria-label="Allowed" />
                      : <X className="size-4 shrink-0 text-muted-foreground" aria-label="Not allowed" />}
                    <span className={cn('flex-1', !r.allowed && 'text-muted-foreground')}>{r.label}</span>
                    {r.reason && <span className="text-xs text-muted-foreground">{r.reason}</span>}
                  </li>
                ))}
              </ul>
              <p className="text-xs text-muted-foreground">A party's host can also bump and invite for their own party.</p>
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  )
}
