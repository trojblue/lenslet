import { afterEach, describe, expect, it, vi } from 'vitest'
import { __resetClientStateForTests, dispatchPresenceLeave, makeIdempotencyKey } from '../client'
import { stubClientWindow } from './browser'

afterEach(() => {
  __resetClientStateForTests()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('generates independent write keys over plain HTTP with storage disabled', () => {
  const { sessionStorage } = stubClientWindow()
  vi.spyOn(sessionStorage, 'getItem').mockImplementation(() => { throw new Error('Storage disabled') })
  vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) })
  const first = makeIdempotencyKey('patch')
  expect(first).toMatch(/^patch:.+/)
  expect(makeIdempotencyKey('patch')).not.toBe(first)
})

describe('presence leave transport', () => {
  it('uses navigator.sendBeacon when available', () => {
    stubClientWindow()
    const sendBeacon = vi.fn<Navigator['sendBeacon']>().mockReturnValue(true)
    vi.stubGlobal('navigator', { sendBeacon })
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response())
    expect(dispatchPresenceLeave('/gallery', 'lease-123')).toBe(true)
    expect(sendBeacon).toHaveBeenCalledOnce()
    expect(sendBeacon.mock.calls[0][0]).toContain('/presence/leave')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('falls back to fetch keepalive when beacon is unavailable', () => {
    stubClientWindow()
    vi.stubGlobal('navigator', {})
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response())
    expect(dispatchPresenceLeave('/gallery', 'lease-123')).toBe(true)
    expect(fetch).toHaveBeenCalledOnce()
    expect(fetch.mock.calls[0][1]).toMatchObject({ method: 'POST', keepalive: true })
  })
})
