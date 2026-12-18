import { DiscordHono } from 'discord-hono'
import type { AppBindings, AppEnv } from './types'
import {
  handleBanlistModal, handleCreateModal, handleEditModal, handleParty, handlePartyAutocomplete,
} from './commands/party'
import {
  handleAwayButton, handleClaimButton, handleHandoffSelect, handleHelpPage, handleJoinButton, handleLeaveButton,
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
      console.warn('Rejected interaction with invalid signature')
      return new Response('Invalid signature', { status: 401 })
    }

    let interaction: any
    try { interaction = JSON.parse(body) } catch { return new Response('Bad JSON', { status: 400 }) }

    // One searchable line per interaction, so "the bot didn't reply" can be
    // matched to a user, a subcommand and what they typed.
    if (interaction.type !== 1) console.log(describeInteraction(interaction))

    const updating = await maintenanceInteraction(env.DB, interaction.type)
    if (updating) return updating

    // Everything goes through discord-hono from here. The body has already been
    // consumed, so re-attach it on a fresh Request; signature stays valid
    // because we pass the same bytes and headers.
    return inner.fetch(
      new Request(req.url, { method: 'POST', headers: req.headers, body }),
      env as any,
      ctx,
    )
  },

  // Parties idle past their tier's threshold are disbanded and their embeds
  // greyed out; expired link codes and client tokens are purged alongside.
  async scheduled(_event: ScheduledController, env: AppBindings, ctx: ExecutionContext): Promise<void> {
    // Mid-deploy the schema may be half migrated; the next run catches up.
    if ((await maintenanceUntil(env.DB)) > Date.now()) return
    if (_event.cron === '* * * * *') {
      ctx.waitUntil((async () => {
        await sweepRulesApproval(env)
        await sweepStaleSessions(env.DB)
      })().catch(e => console.error('Rules approval sweep failed:', e)))
      // Every other minute, fill in who played League games the desktop client
      // reported, once Match-v5 has them (shortly after each game ends). This
      // rides on the every-minute cron: a separate "*/2" trigger was registered
      // but Cloudflare never fired it.
      if (new Date(_event.scheduledTime).getUTCMinutes() % 2 === 0) {
        ctx.waitUntil(resolvePendingGames(env.DB, env.RIOT_API_KEY).then(
          resolved => { if (resolved > 0) console.log(`Resolved ${resolved} pending League game(s)`) },
          e => console.error('game resolve sweep failed:', e),
        ))
      }
      return
    }
    ctx.waitUntil((async () => {
      const disbanded = await sweepInactiveParties(env.DB)
      for (const { party, thresholdMs } of disbanded) {
        const reason = `inactive for ${Math.round(thresholdMs / HOUR)}h`
        console.log(`Auto-disbanding party ${party.id} in guild ${party.guildId} — ${reason}`)
        await tryMarkDisbanded(env, party, reason)
      }
      await sweepExpiredAuth(env.DB)
      await sweepExpiredAdminAuth(env.DB)
    })().catch(e => console.error('scheduled sweep failed:', e)))
    // Separate from the sweep so a CommunityDragon outage can't hold it up.
    ctx.waitUntil(refreshAugmentTextIfStale(env.DB).then(
      count => { if (count != null) console.log(`Refreshed augment text for ${count} augments`) },
      e => console.error('augment text refresh failed:', e),
    ))
  },
}

const INTERACTION_TYPES: Record<number, string> = { 2: 'command', 3: 'component', 4: 'autocomplete', 5: 'modal' }

function describeInteraction(interaction: any): Record<string, unknown> {
  const data = interaction.data ?? {}
  const user = interaction.member?.user ?? interaction.user ?? {}
  const out: Record<string, unknown> = {
    message: 'interaction',
    type: INTERACTION_TYPES[interaction.type] ?? interaction.type,
    userId: user.id,
    username: user.username,
    guildId: interaction.guild_id,
  }
  if (data.custom_id) out.customId = data.custom_id
  if (data.name) {
    // Walk subcommand groups/subcommands down to the leaf options.
    const path = [data.name]
    let options: any[] = data.options ?? []
    while (options.length === 1 && (options[0].type === 1 || options[0].type === 2)) {
      path.push(options[0].name)
      options = options[0].options ?? []
    }
    out.command = path.join(' ')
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
