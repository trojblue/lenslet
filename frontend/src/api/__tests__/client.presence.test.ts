import { afterEach, describe, expect, it, vi } from 'vitest'
import { __resetClientStateForTests, dispatchPresenceLeave, ensureClientId, makeIdempotencyKey } from '../client'
import { stubClientWindow } from './browser'

const SESSION_CLIENT_ID_KEY = 'lenslet.client_id.session'

afterEach(() => {
  __resetClientStateForTests()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('presence client identity', () => {
  it('uses tab-scoped session ids and keeps id stable across refresh for that tab', () => {
    const first = stubClientWindow()
    const tab1Id = ensureClientId()
    expect(tab1Id).toBeTruthy()
    expect(first.sessionStorage.getItem(SESSION_CLIENT_ID_KEY)).toBe(tab1Id)
    expect(first.localStorage.length).toBe(0)

    __resetClientStateForTests()
    expect(ensureClientId()).toBe(tab1Id)

    __resetClientStateForTests()
    const second = stubClientWindow(first.localStorage)
    const tab2Id = ensureClientId()
    expect(tab2Id).toBeTruthy()
    expect(tab2Id).not.toBe(tab1Id)
    expect(second.sessionStorage.getItem(SESSION_CLIENT_ID_KEY)).toBe(tab2Id)
  })

  it('keeps one in-memory identity and distinct write keys when session storage is disabled', () => {
    const { sessionStorage } = stubClientWindow()
    const deny = () => { throw new DOMException('Storage disabled', 'SecurityError') }
    vi.spyOn(sessionStorage, 'getItem').mockImplementation(deny)
    vi.spyOn(sessionStorage, 'setItem').mockImplementation(deny)

    const id = ensureClientId()
    expect(id).toBeTruthy()
    expect(ensureClientId()).toBe(id)
    const first = makeIdempotencyKey('patch')
    const second = makeIdempotencyKey('patch')
    expect(first).toContain(`patch:${id}:`)
    expect(second).toContain(`patch:${id}:`)
    expect(second).not.toBe(first)
  })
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
