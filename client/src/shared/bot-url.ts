/**
 * The link token goes to whatever URL this returns, so only HTTPS is accepted,
 * plus plain HTTP to this machine for a local `wrangler dev`. Anything else
 * (a typo, or an edited config file pointing elsewhere over HTTP) is ignored.
 */
export function usableBotUrl(raw: string | undefined): string | null {
  if (!raw) return null
  try {
    const url = new URL(raw)
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
    return url.protocol === 'https:' || (url.protocol === 'http:' && local) ? raw : null
  } catch {
    return null
  }
}
