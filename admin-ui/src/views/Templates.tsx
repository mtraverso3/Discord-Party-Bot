import { Ellipsis, FileStack, Plus, ShieldCheck, Ban, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { defaultGame, gameChoices } from '../games'
import { useToast } from '../components/Toast'
import { useConfirm } from '../components/Confirm'
import { UserPicker, type UserPickerHandle } from '../components/UserPicker'
import { ChannelSelect } from '../components/ChannelSelect'
import { CheckboxCard, EmptyState, ErrorNote, Field, GameSelect, Meta, PageSkeleton } from '../components/common'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '../components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../components/ui/dialog'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '../components/ui/dropdown-menu'
import { Input } from '../components/ui/input'
import { Textarea } from '../components/ui/textarea'
import { useGuildData } from '../lib/guildData'
import { useLoad } from '../lib/useLoad'
import type { ChannelInfo, GuildSettings, Party, PartyTemplate } from '../types'

type Modal = { kind: 'create' } | { kind: 'edit'; t: PartyTemplate } | { kind: 'apply'; t: PartyTemplate } | null

export function Templates() {
  const guildData = useGuildData()
  const { data: templates, setData: setTemplates, error } = useLoad(() => api<PartyTemplate[]>('/templates'))
  const [settings, setSettings] = useState<GuildSettings | null>(null)
  const [voiceChannels, setVoiceChannels] = useState<ChannelInfo[]>([])
  const [textChannels, setTextChannels] = useState<ChannelInfo[]>([])
  const [modal, setModal] = useState<Modal>(null)
  const toast = useToast()
  const confirm = useConfirm()

  useEffect(() => {
    guildData.getSettings().then(setSettings).catch(() => {})
    guildData.getVoiceChannels().then(setVoiceChannels).catch(() => {})
    guildData.getTextChannels().then(setTextChannels).catch(() => {})
  }, [guildData])

  if (error) return <ErrorNote>Error: {error}</ErrorNote>
  if (!templates) return <PageSkeleton rows={3} />

  const upsert = (t: PartyTemplate) => setTemplates(ts => {
    if (!ts) return [t]
    // The server keeps one default; mirror that here.
    if (t.isDefault) ts = ts.map(x => x.isDefault && x.id !== t.id ? { ...x, isDefault: false } : x)
    const i = ts.findIndex(x => x.id === t.id)
    if (i === -1) return [...ts, t]
    const next = ts.slice()
    next[i] = t
    return next
  })

  const remove = async (t: PartyTemplate) => {
    if (!(await confirm(`Delete template "${t.label}"?`, 'Delete'))) return
    try {
      await api('/templates/' + t.id, { method: 'DELETE' })
      setTemplates(ts => ts ? ts.filter(x => x.id !== t.id) : ts)
      toast('Template deleted')
    } catch (e) { toast((e as Error).message, 'err') }
  }

  const voiceName = (id?: string) => voiceChannels.find(c => c.id === id)?.name
  const textName = (id?: string) => textChannels.find(c => c.id === id)?.name

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          {templates.length} {templates.length === 1 ? 'template' : 'templates'}
        </p>
        <Button onClick={() => setModal({ kind: 'create' })}><Plus />New template</Button>
      </div>

      {templates.length === 0 ? (
        <EmptyState
          icon={<FileStack />}
          title="No templates yet"
          action={<Button size="sm" onClick={() => setModal({ kind: 'create' })}><Plus />New template</Button>}
        >
          Save a party's title, game, cap, voice channel and banlist once, then spin it up for anyone.
        </EmptyState>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {templates.map(t => (
            <Card key={t.id} className="gap-4">
              <CardHeader>
                <CardTitle className="flex min-w-0 items-center gap-2 leading-normal">
                  <span className="truncate">{t.label}</span>
                  {t.isDefault && <Badge variant="outline" className="font-normal text-muted-foreground" title="/party host uses this one when no template is named">Default</Badge>}
                </CardTitle>
                <CardDescription className="truncate">
                  {t.name ? t.name : <span className="italic">Title defaults to the host's name</span>}
                </CardDescription>
                <CardAction>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${t.label}`}><Ellipsis /></Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem variant="destructive" onSelect={() => remove(t)}><Trash2 />Delete</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </CardAction>
              </CardHeader>
              <CardContent className="flex-1 space-y-3">
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
                  <dt className="text-muted-foreground">Game</dt><dd className="truncate">{t.game}</dd>
                  <dt className="text-muted-foreground">Players</dt><dd>{t.maxSize}</dd>
                  {t.voiceChannelId && <><dt className="text-muted-foreground">Voice</dt><dd className="truncate">{voiceName(t.voiceChannelId) ?? 'Unknown channel'}</dd></>}
                  {t.channelId && <><dt className="text-muted-foreground">Posts in</dt><dd className="truncate">#{textName(t.channelId) ?? 'unknown'}</dd></>}
                </dl>
                <Meta
                  className="text-xs"
                  items={[
                    t.rulesRequired && <><ShieldCheck className="size-3.5" />Rules check</>,
                    t.hostMode === 'unclaimed' && 'Starts unclaimed',
                    t.banlist && <><Ban className="size-3.5" />Banlist</>,
                  ]}
                />
                {t.description && <p className="line-clamp-3 text-sm whitespace-pre-line text-muted-foreground">{t.description}</p>}
              </CardContent>
              <CardFooter className="justify-end gap-2 border-t [.border-t]:pt-4">
                <Button variant="ghost" size="sm" onClick={() => setModal({ kind: 'edit', t })}>Edit</Button>
                <Button variant="outline" size="sm" onClick={() => setModal({ kind: 'apply', t })}>Use template</Button>
              </CardFooter>
            </Card>
          ))}
        </div>
      )}

      <Dialog open={modal !== null} onOpenChange={o => { if (!o) setModal(null) }}>
        <DialogContent className={modal?.kind === 'apply' ? 'sm:max-w-lg' : 'sm:max-w-2xl'}>
          {modal?.kind === 'apply' ? (
            <>
              <DialogHeader>
                <DialogTitle>Use “{modal.t.label}”</DialogTitle>
                <DialogDescription>Create a party from this template for a member.</DialogDescription>
              </DialogHeader>
              <ApplyForm t={modal.t} voiceChannels={voiceChannels} textChannels={textChannels} onDone={() => setModal(null)} />
            </>
          ) : modal ? (
            <>
              <DialogHeader>
                <DialogTitle>{modal.kind === 'edit' ? 'Edit template' : 'New template'}</DialogTitle>
                <DialogDescription>Parties made from a template start with these settings.</DialogDescription>
              </DialogHeader>
              <TemplateForm
                key={modal.kind === 'edit' ? modal.t.id : 'new'}
                t={modal.kind === 'edit' ? modal.t : undefined}
                settings={settings}
                voiceChannels={voiceChannels}
                textChannels={textChannels}
                onSaved={x => { upsert(x); setModal(null) }}
                onCancel={() => setModal(null)}
              />
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  )
}

function TemplateForm({ t, settings, voiceChannels, textChannels, onSaved, onCancel }: {
  t?: PartyTemplate
  settings: GuildSettings | null
  voiceChannels: ChannelInfo[]
  textChannels: ChannelInfo[]
  onSaved: (t: PartyTemplate) => void
  onCancel: () => void
}) {
  const toast = useToast()
  const s = settings || { defaultCap: 10 }
  const allowed = gameChoices(settings, t?.game)

  const [label, setLabel] = useState(t?.label || '')
  const [name, setName] = useState(t?.name || '')
  const [game, setGame] = useState(t?.game || defaultGame(settings))
  const [cap, setCap] = useState(t?.maxSize || s.defaultCap)
  const [voice, setVoice] = useState(t?.voiceChannelId || '')
  const [desc, setDesc] = useState(t?.description || '')
  const [bans, setBans] = useState(t?.banlist || '')
  const [rules, setRules] = useState(t?.rulesRequired ?? false)
  const [unclaimed, setUnclaimed] = useState(t?.hostMode === 'unclaimed')
  const [isDefault, setIsDefault] = useState(t?.isDefault ?? false)
  const [channel, setChannel] = useState(t?.channelId || '')
  const [busy, setBusy] = useState(false)

  const submit = async () => {
    if (!label.trim()) return toast('A template label is required.', 'err')
    setBusy(true)
    const payload = {
      label, name, game,
      maxSize: Number(cap),
      voiceChannelId: voice || undefined,
      description: desc,
      banlist: bans,
      rulesRequired: rules,
      hostMode: unclaimed ? 'unclaimed' : 'runner',
      isDefault,
      channelId: channel || undefined,
    }
    try {
      const saved = t
        ? await api<PartyTemplate>('/templates/' + t.id, { method: 'PATCH', body: JSON.stringify(payload) })
        : await api<PartyTemplate>('/templates', { method: 'POST', body: JSON.stringify(payload) })
      toast(t ? 'Template saved' : 'Template created')
      onSaved(saved)
    } catch (e) {
      toast((e as Error).message, 'err')
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="grid gap-5" onSubmit={e => { e.preventDefault(); if (!busy) submit() }}>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label="Template label"><Input value={label} placeholder="e.g. Friday ARAM" maxLength={100} required onChange={e => setLabel(e.target.value)} /></Field>
        <Field label="Party title" hint="{host} becomes the host's name.">
          <Input value={name} placeholder="Optional, e.g. {host}'s customs" maxLength={100} onChange={e => setName(e.target.value)} />
        </Field>
        <Field label="Game"><GameSelect value={game} onChange={setGame} games={allowed} /></Field>
        <Field label="Player cap"><Input type="number" min={2} max={50} value={cap} onChange={e => setCap(Number(e.target.value))} /></Field>
        <Field label="Voice channel" className="sm:col-span-2">
          <ChannelSelect channels={voiceChannels} value={voice} onChange={setVoice} allowNone />
        </Field>
        <Field label="Description" className="sm:col-span-2"><Textarea value={desc} placeholder="Optional" onChange={e => setDesc(e.target.value)} /></Field>
        <Field label="Banlist" hint="One champion per line, assigned to members in join order." className="sm:col-span-2">
          <Textarea className="min-h-28 font-mono text-xs" value={bans} placeholder="Optional" onChange={e => setBans(e.target.value)} />
        </Field>
        <CheckboxCard
          className="sm:col-span-2"
          checked={rules}
          onCheckedChange={setRules}
          title="Require the rules check"
          description="Only members who have passed can join. The rules check must be on for the server."
        />
        <div className="grid gap-4 border-t pt-5 sm:col-span-2">
          <p className="text-sm font-semibold">Posting with /party host</p>
          <CheckboxCard
            checked={isDefault}
            onCheckedChange={setIsDefault}
            title="Default template"
            description="Posted by /party host when no template is named."
          />
          <CheckboxCard
            checked={unclaimed}
            onCheckedChange={setUnclaimed}
            title="Start unclaimed"
            description="Posted with no host, for a player to claim. Otherwise whoever runs /party host is the host."
          />
          <Field label="Post in" hint="Empty: the channel where the command is run.">
            <ChannelSelect channels={textChannels} value={channel} onChange={setChannel} allowNone />
          </Field>
        </div>
      </div>
      <DialogFooter className="sticky -bottom-6 -mx-6 -mb-6 border-t bg-background px-6 py-4">
        <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
        <Button type="submit" busy={busy}>
          {busy ? (t ? 'Saving…' : 'Creating…') : (t ? 'Save template' : 'Create template')}
        </Button>
      </DialogFooter>
    </form>
  )
}

function ApplyForm({ t, voiceChannels, textChannels, onDone }: {
  t: PartyTemplate
  voiceChannels: ChannelInfo[]
  textChannels: ChannelInfo[]
  onDone: () => void
}) {
  const toast = useToast()
  const ownerPicker = useRef<UserPickerHandle>(null)
  const [channel, setChannel] = useState(t.channelId || '')
  const [voice, setVoice] = useState(t.voiceChannelId || '')
  const [unclaimed, setUnclaimed] = useState(t.hostMode === 'unclaimed')
  const [busy, setBusy] = useState(false)

  const submit = async () => {
    const ownerId = unclaimed ? undefined : ownerPicker.current?.getId()
    if (!unclaimed && !ownerId) return toast('Pick an owner from the list or paste a user ID.', 'err')
    setBusy(true)
    try {
      const party = await api<Party>('/templates/' + t.id + '/apply', {
        method: 'POST',
        body: JSON.stringify({
          ownerId,
          unclaimed,
          channelId: channel || textChannels[0]?.id,
          voiceChannelId: voice || undefined,
        }),
      })
      onDone()
      // Drop the admin on the Parties tab so they can see the new party —
      // rather than leaving them staring at the template form with no sign
      // anything happened (which led to double-clicks and duplicates).
      toast(`Created party "${party?.name ?? t.label}"`)
      location.hash = '#/parties'
    } catch (e) {
      toast((e as Error).message, 'err')
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="grid gap-5" onSubmit={e => { e.preventDefault(); if (!busy) submit() }}>
      <div className="grid gap-4">
        <CheckboxCard
          checked={unclaimed}
          onCheckedChange={setUnclaimed}
          title="Post unclaimed"
          description="Anyone can join. Whoever claims it in Discord becomes the host."
        />
        {!unclaimed && <Field label="Host"><UserPicker ref={ownerPicker} placeholder="Search by name, or paste an ID" /></Field>}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Post embed in">
            <ChannelSelect channels={textChannels} value={channel || textChannels[0]?.id || ''} onChange={setChannel} />
          </Field>
          <Field label="Voice channel">
            <ChannelSelect channels={voiceChannels} value={voice} onChange={setVoice} allowNone />
          </Field>
        </div>
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone}>Cancel</Button>
        <Button type="submit" busy={busy}>{busy ? 'Creating…' : 'Create party'}</Button>
      </DialogFooter>
    </form>
  )
}
