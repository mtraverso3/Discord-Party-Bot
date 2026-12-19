// Dashboard routes for party templates.

import type { AppBindings } from '../../types'
import { createTemplate, deleteTemplate, getTemplate, getTemplates, updateTemplate } from '../../store/templates'
import { checkGuildChannels } from '../channels'
import { spawnPartyRoute } from './parties'
import { del, get, json, patch, post, type Route } from '../router'

export const templateRoutes: Route[] = [
  get('/templates', async c => json(await getTemplates(c.env.DB, c.guildId))),
  post('/templates', c => createTemplateRoute(c.env, c.guildId, c.body)),
  patch('/templates/:id', c => updateTemplateRoute(c.env, c.guildId, c.params.id!, c.body)),
  del('/templates/:id', c => deleteTemplateRoute(c.env, c.guildId, c.params.id!)),
  post('/templates/:id/apply', c => applyTemplate(c.env, c.guildId, c.params.id!, c.body, c.identity.userId)),
]

/** A template's channels must be this server's, like a party's. */
async function checkTemplateChannels(env: AppBindings, guildId: string, body: any): Promise<Response | null> {
  const check = await checkGuildChannels(env, guildId, [
    { id: (body?.channelId ?? '').toString() || undefined, kind: 'text' },
    { id: (body?.voiceChannelId ?? '').toString() || undefined, kind: 'voice' },
  ])
  return check.ok ? null : json({ error: check.error }, check.status)
}

async function createTemplateRoute(env: AppBindings, guildId: string, body: any): Promise<Response> {
  const bad = await checkTemplateChannels(env, guildId, body)
  if (bad) return bad
  const result = await createTemplate(env.DB, guildId, body)
  if (!result.ok) return json({ error: result.error }, 400)
  return json(result.template)
}

async function updateTemplateRoute(env: AppBindings, guildId: string, id: string, body: any): Promise<Response> {
  const bad = await checkTemplateChannels(env, guildId, body)
  if (bad) return bad
  const result = await updateTemplate(env.DB, guildId, id, body)
  if (!result.ok) return json({ error: result.error }, result.error === 'Template not found' ? 404 : 400)
  return json(result.template)
}

async function deleteTemplateRoute(env: AppBindings, guildId: string, id: string): Promise<Response> {
  const ok = await deleteTemplate(env.DB, guildId, id)
  return ok ? json({ status: 'deleted' }) : json({ error: 'Template not found' }, 404)
}

/** Create a live party from a saved template, overriding owner/channel/voice. */
async function applyTemplate(
  env: AppBindings, guildId: string, templateId: string, body: any, createdBy?: string,
): Promise<Response> {
  const template = await getTemplate(env.DB, guildId, templateId)
  if (!template) return json({ error: 'Template not found' }, 404)

  return spawnPartyRoute(env, guildId, {
    ownerId: body.ownerId,
    unclaimed: body.unclaimed === true,
    channelId: body.channelId,
    name: template.name,
    description: template.description,
    game: template.game,
    maxSize: template.maxSize,
    // Let the apply form override the template's voice channel when given.
    voiceChannelId: (body.voiceChannelId ?? '').toString() || template.voiceChannelId,
    banlist: template.banlist,
    // The apply form may override, but the template's setting is the default.
    rulesRequired: body.rulesRequired != null ? !!body.rulesRequired : template.rulesRequired,
  }, createdBy)
}
