import { handleAdminApi } from '../src/admin/api'
import { addAdmin } from '../src/store/adminAuth'

/**
 * handleAdminApi, with a magic-link admin's synthetic email first put on its
 * guild's allow-list. The API re-checks the allow-list on every call, so a
 * test acting as `<uid>@<guild>.discord.local` needs that row to exist.
 */
export async function adminApi(
  req: Request, env: Parameters<typeof handleAdminApi>[1], url: URL, email?: string,
): Promise<Response> {
  const m = email?.match(/^(\d+)@([^@.]+)\.discord\.local$/)
  if (m) await addAdmin(env.DB, { guildId: m[2]!, userId: m[1]!, displayName: '', addedBy: null })
  return handleAdminApi(req, env, url, email)
}
