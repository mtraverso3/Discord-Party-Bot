import { DiscordHono } from 'discord-hono'
import type { AppBindings, AppEnv } from './types'
import {
  handleBanlistModal, handleCreateModal, handleEditModal, handleParty, handlePartyAutocomplete,
} from './commands/party'
import {
  handleAwayButton, handleBumpButton, handleClaimButton, handleHandoffSelect, handleHelpPage, handleJoinButton, handleLeaveButton,
  handleQueueButton,
} from './components/buttons'
import { PAGE_BUTTON, START_BUTTON, STEP_BUTTON, handleRulesPage, handleRulesStart, handleRulesStep } from './commands/rules'
import { CREATE_MODAL_PREFIX, EDIT_MODAL_PREFIX } from './lib/modal'
import { HANDOFF_SELECT } from './lib/claim'
import { handleAdmin } from './admin'
import { handleClientApi } from './client-api'
import { handleOidc } from './auth/oidc'
import { handleAuth } from './auth/session'
import { tryMarkDisbanded } from './lib/party'
import { sweepInactiveParties } from './store/parties'
import { sweepExpiredAuth } from './store/clientAuth'
import { sweepExpiredAdminAuth } from './store/adminAuth'
import { resolvePendingGames } from './store/games'
import { landingPage } from './landing'
import { maintenanceInteraction, maintenanceResponse, maintenanceUntil } from './lib/maintenance'
import { sweepRulesApproval } from './lib/rules-sweep'
import { sweepStaleSessions } from './store/rules'
import { refreshAugmentTextIfStale } from './lib/augment-text'
import { annotate, log, nameSpan, routeOf, withSpan } from './lib/telemetry'

// discord-hono reads DISCORD_TOKEN by default; ours is DISCORD_BOT_TOKEN.
// Without this, every c.followup (a REST call since v0.16) would throw.
const inner = new DiscordHono<AppEnv>({
  discordEnv: env => ({ TOKEN: env?.DISCORD_BOT_TOKEN }),
})
  .command('party', handleParty)
  .autocomplete('party', handlePartyAutocomplete)
  .component('party_join', handleJoinButton)
  .component('party_queue', handleQueueButton)
  .component('party_leave', handleLeaveButton)
  .component('party_away', handleAwayButton)
  .component('party_claim', handleClaimButton)
  .component('party_bump', handleBumpButton)
  .component(HANDOFF_SELECT, handleHandoffSelect)
  .component('help_page', handleHelpPage)
  // The rules check runs in this bot now, not a separate Python one.
  .component(START_BUTTON, handleRulesStart)
  .component(STEP_BUTTON, handleRulesStep)
  .component(PAGE_BUTTON, handleRulesPage)
  .modal('party_banlist', handleBanlistModal)
  .modal(CREATE_MODAL_PREFIX, handleCreateModal)
  .modal(EDIT_MODAL_PREFIX, handleEditModal)

const HOUR = 60 * 60 * 1000

export default {
  async fetch(req: Request, env: AppBindings, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url)
    // The root span is just "GET"/"POST" by default; name it after the route
    // (IDs collapsed) so traces group by endpoint. Interactions are renamed
    // below once the body is parsed.
    nameSpan(`${req.method} ${url.pathname.startsWith('/admin/assets/') ? '/admin/assets/*' : routeOf(url.pathname)}`)
    if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) {
      return handleAdmin(req, env)
    }
    if (url.pathname.startsWith('/client/')) {
      return await maintenanceResponse(env.DB) ?? handleClientApi(req, env, url)
    }
    // Discord-identity admin login. These live outside the Access-protected
    // /admin* so browsers and Access itself can reach them unauthenticated.
    if (url.pathname === '/.well-known/openid-configuration' || url.pathname.startsWith('/oidc/')) {
      return handleOidc(req, env, url)
    }
    if (url.pathname.startsWith('/auth/')) {
      return handleAuth(req, env, url)
    }

    // Public landing page — replaces discord-hono's default placeholder at `/`.
    if (req.method === 'GET' && url.pathname === '/') return landingPage()

    if (req.method !== 'POST') return inner.fetch(req, env as any, ctx)

    const body = await req.text()
    const sig = req.headers.get('x-signature-ed25519')
    const ts = req.headers.get('x-signature-timestamp')

    if (!sig || !ts) return new Response('Missing signature', { status: 401 })
    // A well-formed Ed25519 signature is 64 bytes of hex. The timestamp is
    // signed with the body, so refusing stale ones stops a captured
    // interaction from being replayed later.
    if (!/^[0-9a-f]{128}$/i.test(sig) || !freshTimestamp(ts)) {
      return new Response('Invalid signature', { status: 401 })
    }
    if (!(await verifyDiscordSignature(env.DISCORD_PUBLIC_KEY, sig, ts, body))) {
      // Helps diagnose a misconfigured DISCORD_PUBLIC_KEY vs. random scanner traffic.
      log.warn('rejected interaction with invalid signature')
      return new Response('Invalid signature', { status: 401 })
    }

    let interaction: any
    try { interaction = JSON.parse(body) } catch { return new Response('Bad JSON', { status: 400 }) }

    // One searchable line per interaction, so "the bot didn't reply" can be
    // matched to a user, a subcommand and what they typed. The same fields go
    // on the trace, so slow or failing interactions can be found by command.
    const described = describeInteraction(interaction)
    nameSpan(`interaction ${described.name}`)
    annotate({
      'discord.interaction.type': described.interactionType,
      'discord.interaction.name': described.name,
      'discord.guild.id': described.guildId,
      'discord.user.id': described.userId,
    })
    if (interaction.type !== 1) log.info('interaction', described)

    const updating = await maintenanceInteraction(env.DB, interaction.type)
    if (updating) return updating

    // Everything goes through discord-hono from here. The body has already been
    // consumed, so re-attach it on a fresh Request; signature stays valid
    // because we pass the same bytes and headers. discord-hono checks the
    // signature again; that is deliberate, so no path can reach a handler
    // unverified even if the checks above are ever reordered.
    return inner.fetch(
      new Request(req.url, { method: 'POST', headers: req.headers, body }),
      env as any,
      ctx,
    )
  },

  // Parties idle past their tier's threshold are disbanded and their embeds
  // greyed out; expired link codes and client tokens are purged alongside.
  // Each job runs in its own named span and logs one summary line when it did
  // something, so a quiet run costs nothing and a busy one is easy to read.
  async scheduled(event: ScheduledController, env: AppBindings, ctx: ExecutionContext): Promise<void> {
    const everyMinute = event.cron === '* * * * *'
    nameSpan(everyMinute ? 'cron every minute' : 'cron every 15 minutes')
    // Mid-deploy the schema may be half migrated; the next run catches up.
    if ((await maintenanceUntil(env.DB)) > Date.now()) {
      annotate({ 'cron.skipped': 'maintenance' })
      return
    }
    if (everyMinute) {
      ctx.waitUntil(cronJob('rules approval sweep', async () => {
        const removed = await sweepRulesApproval(env)
        const staleQuizzes = await sweepStaleSessions(env.DB)
        return { removed, staleQuizzes }
      }))
      // Every other minute, fill in who played League games the desktop client
      // reported, once Match-v5 has them (shortly after each game ends). This
      // rides on the every-minute cron: a separate "*/2" trigger was registered
      // but Cloudflare never fired it.
      if (new Date(event.scheduledTime).getUTCMinutes() % 2 === 0) {
        ctx.waitUntil(cronJob('league game resolve', async () => ({
          resolved: await resolvePendingGames(env.DB, env.RIOT_API_KEY),
        })))
      }
      return
    }
    ctx.waitUntil(cronJob('idle party sweep', async () => {
      const disbanded = await sweepInactiveParties(env.DB)
      for (const { party, thresholdMs } of disbanded) {
        const idleHours = Math.round(thresholdMs / HOUR)
        log.info('auto-disbanding idle party', { guildId: party.guildId, partyId: party.id, idleHours })
        await tryMarkDisbanded(env, party, `inactive for ${idleHours}h`)
      }
      await sweepExpiredAuth(env.DB)
      await sweepExpiredAdminAuth(env.DB)
      return { disbanded: disbanded.length }
    }))
    // Separate from the sweep so a CommunityDragon outage can't hold it up.
    ctx.waitUntil(cronJob('augment text refresh', async () => ({
      refreshed: (await refreshAugmentTextIfStale(env.DB)) ?? 0,
    })))
  },
}

/** Run one cron job in a span named after it. Counts go on the span; a
 *  summary line is logged only when a count is non-zero, and a failure is
 *  logged as an error (which also marks the span failed). Never throws. */
async function cronJob(job: string, run: () => Promise<Record<string, number>>): Promise<void> {
  const started = Date.now()
  try {
    await withSpan(`cron: ${job}`, { 'cron.job': job }, async () => {
      const counts = await run()
      annotate(Object.fromEntries(Object.entries(counts).map(([k, v]) => [`cron.${k}`, v])))
      if (Object.values(counts).some(n => n > 0)) {
        log.info(`cron: ${job}`, { job, ...counts, durationMs: Date.now() - started })
      }
    })
  } catch (error) {
    log.error(`cron: ${job} failed`, { job, durationMs: Date.now() - started, error })
  }
}

const INTERACTION_TYPES: Record<number, string> = { 1: 'ping', 2: 'command', 3: 'component', 4: 'autocomplete', 5: 'modal' }

type DescribedInteraction = {
  /** What was used: `party create` for a command, `party_join` for a button. */
  name: string
  interactionType: string
  userId?: string
  username?: string
  guildId?: string
  customId?: string
  command?: string
  options?: Record<string, unknown>
}

function describeInteraction(interaction: any): DescribedInteraction {
  const data = interaction.data ?? {}
  const user = interaction.member?.user ?? interaction.user ?? {}
  // Not "type": a log field named "type" may be read as the record's own type
  // by the log pipeline, so it gets a name of its own.
  const out: DescribedInteraction = {
    name: 'ping',
    interactionType: INTERACTION_TYPES[interaction.type] ?? String(interaction.type),
    userId: user.id,
    username: user.username,
    guildId: interaction.guild_id,
  }
  if (data.custom_id) {
    out.customId = data.custom_id
    // custom_ids are "<handler>;<args>"; the handler part names the button.
    out.name = String(data.custom_id).split(';')[0]!
  }
  if (data.name) {
    // Walk subcommand groups/subcommands down to the leaf options.
    const path = [data.name]
    let options: any[] = data.options ?? []
    while (options.length === 1 && (options[0].type === 1 || options[0].type === 2)) {
      path.push(options[0].name)
      options = options[0].options ?? []
    }
    out.command = path.join(' ')
    out.name = out.command
    out.options = Object.fromEntries(options.map(o => [o.name, o.value]))
  }
  return out
}

const SIGNATURE_MAX_AGE_S = 5 * 60

/** Whether an X-Signature-Timestamp (unix seconds) is within five minutes of now. */
function freshTimestamp(ts: string): boolean {
  if (!/^\d{1,12}$/.test(ts)) return false
  return Math.abs(Date.now() / 1000 - Number(ts)) <= SIGNATURE_MAX_AGE_S
}

async function verifyDiscordSignature(
  publicKeyHex: string, signatureHex: string, timestamp: string, body: string,
): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      'raw', hexToBytes(publicKeyHex), { name: 'Ed25519' } as any, false, ['verify'],
    )
    return await crypto.subtle.verify(
      { name: 'Ed25519' } as any,
      key,
      hexToBytes(signatureHex),
      new TextEncoder().encode(timestamp + body),
    )
  } catch {
    return false
  }
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16)
  return out
}
