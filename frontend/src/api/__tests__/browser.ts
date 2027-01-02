import { assert, vi } from 'vitest'
import { MemoryStorage } from '../../lib/__tests__/fixtures'

export function stubClientWindow(localStorage = new MemoryStorage()) {
  const tab = Object.assign(new EventTarget(), {
    location: new URL('http://localhost:5173'),
    localStorage,
    sessionStorage: new MemoryStorage(),
    setTimeout,
    clearTimeout,
  })
  vi.stubGlobal('window', tab)
  return tab
}

export function mockAbortableFetch() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
    const signal = init?.signal
    assert.instanceOf(signal, AbortSignal)
    return new Promise<Response>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  })
}
