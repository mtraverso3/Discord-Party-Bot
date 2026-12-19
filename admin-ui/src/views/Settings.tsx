import { ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import { api } from '../api'
import { useToast } from '../components/Toast'
import { ErrorNote, Field, PageSkeleton } from '../components/common'
import { Alert, AlertDescription } from '../components/ui/alert'
import { Button } from '../components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card'
import { Input } from '../components/ui/input'
import { useGuildData } from '../lib/guildData'
import { useLoad } from '../lib/useLoad'
import type { GuildSettings } from '../types'

export function Settings() {
  const guildData = useGuildData()
  const { data: settings, error } = useLoad(() => guildData.getSettings(true))
  if (error) return <ErrorNote>Error: {error}</ErrorNote>
  if (!settings) return <PageSkeleton rows={3} />
  return <SettingsForm initial={settings} />
}

function SettingsForm({ initial }: { initial: GuildSettings }) {
  const toast = useToast()
  const guildData = useGuildData()

  const [maxParties, setMaxParties] = useState(initial.maxParties)
  const [defaultCap, setDefaultCap] = useState(initial.defaultCap)
  const [saved, setSaved] = useState(initial)
  const [saving, setSaving] = useState(false)

  const dirty = Number(maxParties) !== saved.maxParties || Number(defaultCap) !== saved.defaultCap

  const save = async () => {
    setSaving(true)
    try {
      const s = await api<GuildSettings>('/settings', {
        method: 'PATCH',
        body: JSON.stringify({ maxParties: Number(maxParties), defaultCap: Number(defaultCap) }),
      })
      guildData.setSettings(s)
      setSaved(s)
      toast('Settings saved')
    } catch (e) {
      toast((e as Error).message, 'err')
    } finally {
      setSaving(false)
    }
  }

  return (
    <form className="max-w-3xl space-y-4" onSubmit={e => { e.preventDefault(); save() }}>
      <Card>
        <CardHeader>
          <CardTitle>Party limits</CardTitle>
          <CardDescription>Enforced by the bot when members create or edit parties.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Max concurrent parties" hint="Between 1 and 50.">
              <Input type="number" min={1} max={50} value={maxParties} onChange={e => setMaxParties(Number(e.target.value))} />
            </Field>
            <Field label="Default player cap" hint="Pre-filled in the create modal. Between 2 and 50.">
              <Input type="number" min={2} max={50} value={defaultCap} onChange={e => setDefaultCap(Number(e.target.value))} />
            </Field>
          </div>
          <div className="flex items-center justify-end gap-3">
            {dirty && <span className="text-sm text-muted-foreground">Unsaved changes</span>}
            <Button type="submit" busy={saving} disabled={!dirty && !saving}>{saving ? 'Saving…' : 'Save'}</Button>
          </div>
        </CardContent>
      </Card>

      <Alert variant="info">
        <ShieldCheck />
        <AlertDescription className="text-foreground/80">
          Who can post, claim and bump parties, and invite from the desktop client, is set under{' '}
          <a className="font-medium text-foreground underline underline-offset-4" href="#/permissions">Permissions</a>.
        </AlertDescription>
      </Alert>
    </form>
  )
}
