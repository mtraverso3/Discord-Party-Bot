// A small method + path router for the dashboard API. Each area of the API
// (parties, templates, users, the server itself) declares its routes in
// src/admin/routes/; src/admin/api.ts authenticates, scopes and audits the
// request, then dispatches it here.

import type { AppBindings, DashboardActor } from '../types'
import type { AdminIdentity } from './api'

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

export interface AdminContext {
  req: Request
  env: AppBindings
  url: URL
  /** The server being managed; empty only on the routes that take none. */
  guildId: string
  /** The parsed JSON body of a POST or PATCH, else {}. */
  body: any
  identity: AdminIdentity
  /** The Access email, when the admin signed in with one. */
  email?: string
  /** Who the change is made and recorded as. */
  actor: DashboardActor
  /** Values of the route's `:name` segments. */
  params: Record<string, string>
}

export type AdminHandler = (c: AdminContext) => Promise<Response>

export interface Route {
  method: string
  pattern: RegExp
  keys: string[]
  handler: AdminHandler
}

function route(method: string, path: string, handler: AdminHandler): Route {
  const keys: string[] = []
  const source = path.replace(/:(\w+)/g, (_, key: string) => {
    keys.push(key)
    return '([^/]+)'
  })
  return { method, pattern: new RegExp(`^${source}$`), keys, handler }
}

export const get = (path: string, handler: AdminHandler) => route('GET', path, handler)
export const post = (path: string, handler: AdminHandler) => route('POST', path, handler)
export const patch = (path: string, handler: AdminHandler) => route('PATCH', path, handler)
export const del = (path: string, handler: AdminHandler) => route('DELETE', path, handler)

/** The route for this method and path, with its path parameters. */
export function matchRoute(
  routes: readonly Route[], method: string, path: string,
): { handler: AdminHandler; params: Record<string, string> } | null {
  for (const r of routes) {
    if (r.method !== method) continue
    const m = r.pattern.exec(path)
    if (!m) continue
    const params: Record<string, string> = {}
    r.keys.forEach((key, i) => { params[key] = m[i + 1]! })
    return { handler: r.handler, params }
  }
  return null
}
