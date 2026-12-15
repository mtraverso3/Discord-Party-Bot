import { describe, expect, it } from 'vitest'
import { usableBotUrl } from '../src/shared/bot-url'

describe('usableBotUrl', () => {
  it('accepts HTTPS anywhere and HTTP only to this machine', () => {
    expect(usableBotUrl('https://partybot.example.com')).toBe('https://partybot.example.com')
    expect(usableBotUrl('http://localhost:8787')).toBe('http://localhost:8787')
    expect(usableBotUrl('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787')
  })

  it('ignores plain HTTP to other hosts, junk and nothing', () => {
    expect(usableBotUrl('http://partybot.example.com')).toBeNull()
    expect(usableBotUrl('file:///etc/passwd')).toBeNull()
    expect(usableBotUrl('not a url')).toBeNull()
    expect(usableBotUrl(undefined)).toBeNull()
  })
})
