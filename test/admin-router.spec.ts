import { describe, expect, it } from 'vitest'
import { ADMIN_ROUTES } from '../src/admin/api'
import { matchRoute } from '../src/admin/router'

// Every endpoint the dashboard calls, so a route can't go missing in a refactor.
const ENDPOINTS: [string, string][] = [
  ['GET', '/me'], ['GET', '/guilds'], ['GET', '/lol/augment-text'],
  ['GET', '/settings'], ['PATCH', '/settings'], ['GET', '/channels'],
  ['GET', '/admins'], ['POST', '/admins'], ['DELETE', '/admins/123'],
  ['GET', '/log'], ['GET', '/history'], ['GET', '/history/42'],
  ['GET', '/parties'], ['POST', '/parties'], ['POST', '/clear'],
  ['GET', '/parties/ABC123'], ['PATCH', '/parties/ABC123'], ['DELETE', '/parties/ABC123'],
  ['POST', '/parties/ABC123/close'], ['POST', '/parties/ABC123/open'], ['POST', '/parties/ABC123/bump'],
  ['GET', '/parties/ABC123/voice'], ['GET', '/parties/ABC123/games'], ['PATCH', '/parties/ABC123/banlist'],
  ['POST', '/parties/ABC123/members'], ['DELETE', '/parties/ABC123/members/9'],
  ['POST', '/parties/ABC123/members/9/approve'], ['POST', '/parties/ABC123/members/9/promote'],
  ['POST', '/parties/ABC123/queue/9/move'], ['DELETE', '/parties/ABC123/queue/9'],
  ['GET', '/templates'], ['POST', '/templates'], ['PATCH', '/templates/t1'], ['DELETE', '/templates/t1'],
  ['POST', '/templates/t1/apply'],
  ['GET', '/members'], ['GET', '/members/resolve'], ['GET', '/members/avatars'],
  ['GET', '/users/9'], ['PATCH', '/users/9/profile'], ['GET', '/users/9/history'], ['GET', '/users/9/games'],
  ['GET', '/users/9/notes'], ['POST', '/users/9/notes'], ['PATCH', '/users/9/notes/3'], ['DELETE', '/users/9/notes/3'],
]

describe('admin routes', () => {
  it.each(ENDPOINTS)('%s %s has a handler', (method, path) => {
    expect(matchRoute(ADMIN_ROUTES, method, path)).not.toBeNull()
  })

  it('passes path parameters through', () => {
    expect(matchRoute(ADMIN_ROUTES, 'POST', '/parties/ABC123/members/9/approve')?.params)
      .toEqual({ id: 'ABC123', user: '9' })
  })

  it('matches nothing for an unknown method or a longer path', () => {
    expect(matchRoute(ADMIN_ROUTES, 'PUT', '/parties/ABC123')).toBeNull()
    expect(matchRoute(ADMIN_ROUTES, 'GET', '/parties/ABC123/nope')).toBeNull()
  })
})
