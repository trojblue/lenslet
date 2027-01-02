import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as client from '../client'
import { stubClientWindow } from './browser'
import { persistenceStatus } from './sidecars'

class FakeEventSource extends EventTarget {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSED = 2
  static instances: FakeEventSource[] = []

  static latest() {
    const { instances } = FakeEventSource
    return instances[instances.length - 1]
  }

  readyState = FakeEventSource.CONNECTING
  onopen?: (event: Event) => void
  onerror?: (event: Event) => void

  constructor(readonly url: string) {
    super()
    FakeEventSource.instances.push(this)
  }

  close() {
    this.readyState = FakeEventSource.CLOSED
  }

  emitOpen() {
    this.readyState = FakeEventSource.OPEN
    this.onopen?.(new Event('open'))
  }

  emitError() {
    this.close()
    this.onerror?.(new Event('error'))
  }

  emitEvent(type: string, data: unknown, id: number) {
    this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data), lastEventId: String(id) }))
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  stubClientWindow()
  vi.stubGlobal('EventSource', FakeEventSource)
})

afterEach(() => {
  client.__resetClientStateForTests()
  FakeEventSource.instances = []
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('event stream reconnect lifecycle', () => {
  it('reconnects with backoff and recovers to live status', () => {
    client.connectEvents(0)
    expect(client.getEventStatus()).toBe('connecting')
    expect(FakeEventSource.instances).toHaveLength(1)

    const first = FakeEventSource.latest()
    expect(first.url).toContain('last_event_id=0')
    first.emitOpen()
    expect(client.getEventStatus()).toBe('live')

    first.emitError()
    expect(client.getEventStatus()).toBe('reconnecting')

    vi.advanceTimersByTime(1000)
    expect(FakeEventSource.instances).toHaveLength(2)

    const second = FakeEventSource.latest()
    second.emitOpen()
    expect(client.getEventStatus()).toBe('live')

    client.disconnectEvents()
    expect(client.getEventStatus()).toBe('offline')
  })

  it('uses polling during long outages and retries on network recovery until the stream opens', () => {
    client.connectEvents(0)
    expect(FakeEventSource.instances).toHaveLength(1)

    const delays = [1000, 2000, 4000, 8000]
    for (const delay of delays) {
      FakeEventSource.latest().emitError()
      expect(client.getEventStatus()).toBe('reconnecting')
      vi.advanceTimersByTime(delay)
    }

    expect(FakeEventSource.instances).toHaveLength(5)
    FakeEventSource.latest().emitError()
    expect(client.getEventStatus()).toBe('offline')
    expect(client.getPollingStatus()).toBe(true)

    // A network hint can arrive before this server is reachable.
    const online = () => window.dispatchEvent(new Event('online'))
    online()
    online()
    expect(FakeEventSource.instances).toHaveLength(6)
    expect(client.getEventStatus()).toBe('reconnecting')
    expect(client.getPollingStatus()).toBe(true)
    FakeEventSource.latest().emitError()
    vi.advanceTimersByTime(16_000)
    expect(FakeEventSource.instances).toHaveLength(6)

    online()
    expect(FakeEventSource.instances).toHaveLength(7)
    FakeEventSource.latest().emitOpen()
    expect(client.getEventStatus()).toBe('live')
    expect(client.getPollingStatus()).toBe(false)
    FakeEventSource.latest().emitError()
    client.disconnectEvents()
    online()
    vi.runAllTimers()
    expect(FakeEventSource.instances).toHaveLength(7)
  })

  it('starts at the boot snapshot and resumes at the last event received by this page', () => {
    client.connectEvents(39, 'first')
    const first = FakeEventSource.latest()
    expect(first.url).toContain('last_event_id=39')
    expect(first.url).toContain('epoch=first')
    first.emitOpen()
    first.emitEvent('item-updated', { path: '/a.jpg', version: 1 }, 42)
    first.emitError()
    first.emitEvent('presence', { gallery_id: '/old' }, 52)
    first.emitOpen()
    expect(client.getEventStatus()).toBe('reconnecting')

    vi.advanceTimersByTime(1000)
    const second = FakeEventSource.latest()
    expect(second.url).toContain('last_event_id=42')
    expect(second.url).toContain('epoch=first')
    second.emitOpen()
    second.emitEvent('sync-required', { epoch: 'restarted' }, 0)
    second.emitError()
    vi.advanceTimersByTime(1000)
    const third = FakeEventSource.latest()
    expect(third.url).toContain('last_event_id=0')
    expect(third.url).toContain('epoch=restarted')

    client.disconnectEvents()
  })

  it('delivers persistence watermark events to sync subscribers', () => {
    const listener = vi.fn()
    const unsubscribe = client.subscribeEvents(listener)

    client.connectEvents(0)
    FakeEventSource.latest().emitEvent('persistence', persistenceStatus('epoch-a', 4), 5)

    expect(listener).toHaveBeenCalledWith(expect.objectContaining({
      type: 'persistence',
      id: 5,
      data: expect.objectContaining({ state: 'saved' }),
    }))
    unsubscribe()
    client.disconnectEvents()
  })

  it('delivers table source and shared view updates and notifies health refresh subscribers', () => {
    const eventListener = vi.fn()
    const healthListener = vi.fn()
    const unsubscribeEvent = client.subscribeEvents(eventListener)
    const unsubscribeHealth = client.subscribeHealthRefresh(healthListener)

    client.connectEvents(0)
    const update = { state: 'restart-required', generation: 'generation-a', message: 'restart required' }
    FakeEventSource.latest().emitEvent('table-source', update, 6)
    FakeEventSource.latest().emitEvent('views-updated', { state: 'current' }, 7)
    client.requestHealthRefresh()

    expect(eventListener).toHaveBeenCalledWith({
      type: 'views-updated',
      id: 7,
      data: { state: 'current' },
    })
    expect(eventListener).toHaveBeenCalledWith({
      type: 'table-source',
      id: 6,
      data: update,
    })
    expect(healthListener).toHaveBeenCalledTimes(1)
    unsubscribeEvent()
    unsubscribeHealth()
    client.disconnectEvents()
  })
})
