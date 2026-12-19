import type { AppBindings } from '../types'
import { knownNames } from '../store/names'
import { getMemberDisplayName } from './discord'

/** Discord lookups run this many at a time, to stay clear of its rate limits. */
const DISCORD_BATCH = 5

/**
 * Display names for a set of users on a server. Names already recorded in D1
 * are used as they are; only the rest are looked up on Discord (cached there
 * for an hour). Users nobody can name are left out.
 */
export async function resolveNames(env: AppBindings, guildId: string, userIds: string[]): Promise<Record<string, string>> {
  const ids = [...new Set(userIds)]
  const names = await knownNames(env.DB, guildId, ids)
  const missing = ids.filter(id => !(id in names))
  for (let i = 0; i < missing.length; i += DISCORD_BATCH) {
    await Promise.all(missing.slice(i, i + DISCORD_BATCH).map(async id => {
      const name = await getMemberDisplayName(env.DISCORD_BOT_TOKEN, guildId, id).catch(() => null)
      if (name) names[id] = name
    }))
  }
  return names
}
