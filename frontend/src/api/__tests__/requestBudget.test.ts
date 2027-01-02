import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deferred } from '../../lib/__tests__/fixtures'
import type { BrowseEndpoint, RequestPriority } from '../../lib/browseHotpath'
import {
  cancelBrowseRequests,
  getBrowseRequestBudgetSnapshot,
  hasSlowThumbnails,
  shouldExtendThumbnailLead,
  resetBrowseRequestBudgetForTests,
  runWithRequestBudget,
  setLiveRemoteThumbnails,
} from '../requestBudget'

function queueRequest(kind: BrowseEndpoint | 'facets', priority?: RequestPriority, onStart?: () => void) {
  const response = deferred<number>()
  const task = runWithRequestBudget(kind, () => {
    onStart?.()
    return response
  }, priority)
  return { ...task, resolve: response.resolve }
}

function complete(requests: ReturnType<typeof queueRequest>[], value = 1) {
  for (const request of requests) request.resolve(value)
  return Promise.all(requests.map(request => request.promise))
}

function thumbnailBatch() {
  const started: string[] = []
  const batch = deferred<void>()
  const load = (name: string, priority: RequestPriority, response = batch) =>
    runWithRequestBudget('thumb', () => {
      started.push(name)
      return response
    }, priority)
  return { started, load, release: batch.resolve }
}

function observeTransfers() {
  const disconnect = vi.fn()
  let send!: (entries: unknown[]) => void
  vi.stubGlobal('window', { location: { origin: 'https://gallery.test' } })
  vi.stubGlobal('PerformanceObserver', class {
    constructor(callback: (list: unknown) => void) {
      send = entries => callback({ getEntriesByType: () => entries })
    }
    observe() {}
    disconnect = disconnect
  })
  return { report: (entries: unknown[]) => send(entries), disconnect }
}

const cold = {
  name: 'https://gallery.test/thumb?path=photo.jpg', nextHopProtocol: 'http/1.1',
  requestStart: 5, responseStart: 620, responseEnd: 630, transferSize: 24000, encodedBodySize: 23700,
  serverTiming: [{ name: 'thumbnail', duration: 600 }],
}

beforeEach(resetBrowseRequestBudgetForTests)

afterEach(() => {
  cancelBrowseRequests()
  resetBrowseRequestBudgetForTests()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('browse request budget', () => {
  it('leaves room for opening a photo during cold HTTP/1.1 reads without cancelling the first grid', async () => {
    const { report, disconnect } = observeTransfers()
    vi.stubGlobal('navigator', {})
    const starts: number[] = []
    const load = (id: number, priority: RequestPriority) => queueRequest('thumb', priority, () => starts.push(id))
    const photos = Array.from({ length: 10 }, (_, i) => load(i, 'visible'))
    await Promise.resolve()
    expect(starts).toEqual([0, 1, 2, 3, 4, 5])

    // The event stream can open after the gallery. Network hints are optional.
    setLiveRemoteThumbnails(true)
    report([cold])
    await complete(photos.slice(0, 2))
    const focus = load(10, 'demand')
    expect(getBrowseRequestBudgetSnapshot().inflight.thumb).toBe(4)
    await complete([photos[2]])
    expect(starts).toEqual([0, 1, 2, 3, 4, 5, 10])

    report([{ ...cold, serverTiming: [{ name: 'thumbnail', duration: 2 }] }])
    await complete([focus])
    expect(getBrowseRequestBudgetSnapshot().inflight.thumb).toBe(6)
    await complete(photos)
    expect(starts.slice(7)).toEqual([6, 7, 8, 9])
    expect(disconnect).toHaveBeenCalledOnce()
  })

  it('reserves only on measured server-bound HTTP/1.1 work in the current live remote gallery', async () => {
    const { report } = observeTransfers()
    vi.stubGlobal('navigator', { connection: { effectiveType: '4g', saveData: false } })
    const task = queueRequest('thumb')
    const limit = () => getBrowseRequestBudgetSnapshot().limits.thumb
    report([cold])
    expect(limit()).toBe(6)
    setLiveRemoteThumbnails(true)
    for (const change of [
      { transferSize: 0 }, { transferSize: 300 }, { name: 'https://other.test/thumb?path=a' },
      { nextHopProtocol: 'h2' }, { nextHopProtocol: 'h3' }, { nextHopProtocol: '' },
      { serverTiming: [] }, { responseEnd: 1400 },
      { responseStart: 50, responseEnd: 51, serverTiming: [{ name: 'thumbnail', duration: 40 }] },
    ]) {
      report([{ ...cold, ...change }])
      expect(limit()).toBe(6)
    }
    report([cold])
    expect(limit()).toBe(4)
    report([{ ...cold, nextHopProtocol: 'h2' }])
    expect(limit()).toBe(6)
    report([cold])
    expect(limit()).toBe(4)
    setLiveRemoteThumbnails(false)
    setLiveRemoteThumbnails(true)
    expect(limit()).toBe(6)
    await complete([task])
  })

  it.each(['http/1.1', 'h2'])('admits a focused photo during busy %s reads', async nextHopProtocol => {
    const read = { ...cold, nextHopProtocol }
    const { report } = observeTransfers()
    vi.stubGlobal('navigator', { connection: { effectiveType: '4g', saveData: false } })
    const starts: number[] = []
    const photos = Array.from({ length: 12 }, (_, i) => queueRequest('thumb', 'incoming', () => starts.push(i)))
    report([read])
    await Promise.resolve()
    expect(starts).toEqual([11, 10, 9, 8])
    photos[0].prioritize?.('demand')
    await Promise.resolve()
    expect(starts).toEqual([11, 10, 9, 8, 0])
    const next = queueRequest('thumb', 'demand', () => starts.push(12))
    await Promise.resolve()
    expect(starts).toEqual([11, 10, 9, 8, 0, 12])
    await complete([next])
    expect(starts).toHaveLength(6)
    for (const photo of photos.slice(1)) photo.prioritize?.('visible')
    await Promise.resolve()
    expect(starts).toHaveLength(7)
    expect(shouldExtendThumbnailLead()).toBe(true)
    report([{ ...read, transferSize: 0 }])
    expect(shouldExtendThumbnailLead()).toBe(false)
    expect(shouldExtendThumbnailLead(true)).toBe(true)
    vi.stubGlobal('navigator', { connection: { effectiveType: '4g', saveData: true } })
    expect(shouldExtendThumbnailLead(true)).toBe(false)
    vi.stubGlobal('navigator', { connection: { effectiveType: '4g', saveData: false } })
    setLiveRemoteThumbnails(true)
    expect(shouldExtendThumbnailLead(true)).toBe(false)
    report([read])
    expect(shouldExtendThumbnailLead()).toBe(false)
    await complete(photos)
    expect(new Set(starts).size).toBe(photos.length + 1)
  })

  it('gives busy workers the visible photos before starting an offscreen row', async () => {
    const { report } = observeTransfers()
    vi.stubGlobal('navigator', { connection: { effectiveType: '4g', saveData: false } })
    const starts: number[] = []
    const photos = Array.from({ length: 6 }, (_, i) =>
      queueRequest('thumb', i < 5 ? 'visible' : 'prefetch', () => starts.push(i)))
    report([cold])
    await Promise.resolve()
    expect(starts).toEqual([0, 1, 2, 3, 4])
    await complete([photos[0]])
    expect(starts).toHaveLength(5)
    await complete([photos[1]])
    expect(starts[5]).toBe(5)
    await complete(photos)
  })

  it('restores visible priority when a fast pass stops during a local decode', async () => {
    const { report } = observeTransfers()
    vi.stubGlobal('navigator', { connection: { effectiveType: '4g', saveData: false } })
    const time = vi.spyOn(performance, 'now').mockReturnValue(20)
    const starts: number[] = []
    const photos = Array.from({ length: 12 }, (_, i) => {
      if (i === 6) report([cold])
      return queueRequest('thumb', i < 6 ? 'visible' : 'incoming', () => starts.push(i))
    })
    try {
      await Promise.resolve()
      expect(starts).toEqual([0, 11, 10, 9])
      time.mockReturnValue(120)
      await complete([photos[9]])
      expect(starts[4]).toBe(1)
    } finally {
      await complete(photos)
    }
    expect(starts).toHaveLength(photos.length)
    expect(new Set(starts).size).toBe(photos.length)
  })

  it.each(['remove', 'demote', 'focus'])('refills the viewport after a queued photo changes (%s)', async action => {
    const { report } = observeTransfers()
    vi.stubGlobal('navigator', { connection: { effectiveType: '4g', saveData: false } })
    const starts: number[] = []
    const photos = Array.from({ length: 10 }, (_, i) =>
      queueRequest('thumb', i < 6 ? 'visible' : 'incoming', () => starts.push(i)))
    const done = Promise.allSettled(photos.map(task => task.promise))
    report([cold])
    await Promise.resolve()
    expect(starts).toEqual([0, 9, 8, 7])

    const lastIncoming = photos[6]
    if (action === 'remove') lastIncoming.abort?.()
    if (action === 'demote') lastIncoming.prioritize?.('prefetch', true)
    if (action === 'focus') {
      report([{ ...cold, transferSize: 0 }])
      photos[5].prioritize?.('demand')
    }
    await Promise.resolve()
    expect(starts.slice(4)).toEqual(action === 'focus' ? [5, 6] : [1, 2])
    for (const photo of photos) photo.resolve(0)
    const failed = (await done).filter(result => result.status === 'rejected')
    expect(failed).toHaveLength(action === 'remove' ? 1 : 0)
  })

  it('keeps one moving read on a slow origin, then immediately admits focus and the settled viewport', async () => {
    const { report } = observeTransfers()
    vi.stubGlobal('navigator', {})
    setLiveRemoteThumbnails(true)
    const first = queueRequest('thumb')
    const ordinary = {
      ...cold, responseStart: 220, responseEnd: 240, serverTiming: [{ name: 'thumbnail', duration: 200 }],
    }
    report(Array(6).fill(ordinary))
    expect(hasSlowThumbnails()).toBe(false)
    report([{ ...cold, transferSize: 0 }, ordinary, cold, ordinary])
    expect(hasSlowThumbnails()).toBe(false)
    report([ordinary])
    expect(hasSlowThumbnails()).toBe(true)
    await complete([first])

    // Let the initial grid drain before scrolling. All moving cards stay
    // subscribed, so a focus change or a stop can reuse their requests.
    const started: number[] = []
    const photos = Array.from({ length: 8 }, (_, i) => queueRequest('thumb', 'incoming', () => started.push(i)))
    await Promise.resolve()
    expect(started).toEqual([7])
    photos[1].prioritize?.('demand')
    await Promise.resolve()
    expect(started).toEqual([7, 1])
    for (const photo of photos) photo.prioritize?.('visible')
    await Promise.resolve()
    expect(started).toHaveLength(6)
    expect(new Set(started).size).toBe(6)
    await complete(photos)
    expect(new Set(started).size).toBe(8)
    cancelBrowseRequests(['thumb'])
    expect(hasSlowThumbnails()).toBe(false)
  })

  it('restores lookahead on a warm or network-bound response and forgets the old source', async () => {
    const { report } = observeTransfers()
    vi.stubGlobal('navigator', {})
    setLiveRemoteThumbnails(true)
    const task = queueRequest('thumb')
    const batch = Array(4).fill({ ...cold, nextHopProtocol: 'h2' })
    for (const change of [{ transferSize: 0 }, { serverTiming: [] }, { responseEnd: 1600 }]) {
      report(batch)
      expect(hasSlowThumbnails()).toBe(true)
      report([{ ...cold, ...change }])
      expect(hasSlowThumbnails()).toBe(false)
    }
    report(batch)
    setLiveRemoteThumbnails(false)
    setLiveRemoteThumbnails(true)
    expect(hasSlowThumbnails()).toBe(false)
    await complete([task])
  })

  it('borrows thumbnail slots only for incoming rows on a measured fast connection', async () => {
    const connection = { effectiveType: '4g', saveData: false }
    const { report, disconnect } = observeTransfers()
    vi.stubGlobal('navigator', { connection })
    const response = {
      name: 'https://gallery.test/thumb?path=photo.jpg', nextHopProtocol: 'h2',
      requestStart: 5, responseStart: 185, responseEnd: 201, transferSize: 24000, encodedBodySize: 23700,
      serverTiming: ['queue', 'serialize', 'thumbnail'].map(name => ({ name, duration: 1 })),
    }
    const snapshot = getBrowseRequestBudgetSnapshot
    const visible = Array.from({ length: 8 }, () => queueRequest('thumb', 'visible'))
    await Promise.resolve()
    report(Array(6).fill(response))
    expect(snapshot().limits.thumb).toBe(6)
    const arrivals = Array.from({ length: 12 }, () => queueRequest('thumb', 'incoming'))
    expect(snapshot().limits.thumb).toBe(10)
    await complete([visible[0]])
    expect(snapshot().inflight.thumb).toBe(10)

    // A bandwidth drop drains the extra slots without cancelling any work.
    report([{ ...response, responseEnd: 390 }])
    await complete([...visible, ...arrivals])
    expect(disconnect).toHaveBeenCalledOnce()
    expect(snapshot().limits.thumb).toBe(6)
    const next = Array.from({ length: 12 }, () => queueRequest('thumb', 'incoming'))
    await Promise.resolve()
    for (const change of [
      { nextHopProtocol: 'http/1.1' }, { serverTiming: [] }, { transferSize: 0 },
      { encodedBodySize: 1200 }, { responseStart: 150, responseEnd: 230 },
      { name: 'https://another.test/thumb?path=photo.jpg' },
      { serverTiming: [...response.serverTiming.slice(0, 2), { name: 'thumbnail', duration: 130 }] },
    ]) {
      report(Array(6).fill({ ...response, ...change }))
      expect(snapshot().limits.thumb).toBe(6)
    }
    // Overlap alone can't qualify a new link. Once qualified, six
    // concurrent 4.7 Mbit/s downloads can sustain the larger window.
    const shared = { ...response, responseEnd: 225 }
    report(Array(6).fill(shared))
    expect(snapshot().limits.thumb).toBe(6)
    report(Array(6).fill(response))
    report(Array(6).fill(shared))
    expect(snapshot().limits.thumb).toBe(10)
    // Spread across 120ms, the same transfers indicate a slowdown.
    report(Array.from({ length: 6 }, (_, i) => ({
      ...shared, requestStart: 5 + i * 16, responseStart: 185 + i * 16, responseEnd: 225 + i * 16,
    })))
    expect(snapshot().limits.thumb).toBe(6)
    report(Array(6).fill(response))
    expect(snapshot().limits.thumb).toBe(10)
    connection.saveData = true
    expect(snapshot().limits.thumb).toBe(6)
    report(Array(6).fill(response))
    connection.saveData = false
    expect(snapshot().limits.thumb).toBe(6)
    report(Array(6).fill({ ...response, nextHopProtocol: 'h3' }))
    expect(snapshot().limits.thumb).toBe(10)
    cancelBrowseRequests(['thumb'])
    for (const task of next) await expect(task.promise).rejects.toMatchObject({ name: 'AbortError' })
    expect(disconnect).toHaveBeenCalledTimes(2)
  })

  it('does not publish browser globals during module import', async () => {
    vi.resetModules()
    vi.stubGlobal('window', {})

    await import('../requestBudget')

    expect(window.__lensletBrowseHotpath).toBeUndefined()
  })

  it('publishes default counters when telemetry is explicitly initialized', async () => {
    vi.resetModules()
    vi.stubGlobal('window', {})
    const budget = await import('../requestBudget')

    budget.initializeBrowseRequestBudgetTelemetry()

    expect(window.__lensletBrowseHotpath?.requestBudget).toMatchObject({
      limits: { folders: 2, thumb: 6, file: 3 },
      inflight: { folders: 0, thumb: 0, file: 0 },
      queued: { folders: 0, thumb: 0, file: 0 },
    })
  })

  it('keeps endpoint peaks within configured limits', async () => {
    const limits = { folders: 2, thumb: 6, file: 3 }
    const batches = (['folders', 'thumb', 'file'] as const).map(endpoint =>
      Array.from({ length: limits[endpoint] + 1 }, () => queueRequest(endpoint)),
    )

    const queued = getBrowseRequestBudgetSnapshot()
    expect(queued.inflight).toEqual(limits)
    expect(queued.queued).toEqual({ folders: 1, thumb: 1, file: 1 })

    for (const [first] of batches) {
      first.resolve(1)
      await expect(first.promise).resolves.toBe(1)
    }
    await Promise.resolve()
    await complete(batches.flatMap(batch => batch.slice(1)), 2)

    const snapshot = getBrowseRequestBudgetSnapshot()
    expect(snapshot.peakInflight).toEqual(limits)
    expect(snapshot.inflight).toEqual({ folders: 0, thumb: 0, file: 0 })
    expect(snapshot.queued).toEqual({ folders: 0, thumb: 0, file: 0 })
  })

  it('admits chart batches alongside the page without expanding background pagination', async () => {
    const started: number[] = []
    const requests = ['folders', 'facets', 'facets', 'facets', 'facets', 'folders'] as const
    const tasks = requests.map((kind, index) =>
      queueRequest(kind, index === 5 ? 'visible' : 'demand', () => started.push(index)),
    )
    await Promise.resolve()
    expect(started).toEqual([0, 1, 2, 3])
    tasks[4].abort?.()
    await expect(tasks[4].promise).rejects.toMatchObject({ name: 'AbortError' })
    for (const i of [1, 2]) {
      tasks[i].resolve(i)
      await tasks[i].promise
    }
    expect(started).toEqual([0, 1, 2, 3])
    tasks[3].resolve(3)
    await tasks[3].promise
    expect(started).toEqual([0, 1, 2, 3, 5])
    for (const i of [0, 5]) {
      tasks[i].resolve(i)
      await tasks[i].promise
    }
    expect(getBrowseRequestBudgetSnapshot().limits.folders).toBe(2)
  })

  it('enforces endpoint in-flight caps and queues overflow', async () => {
    const started: number[] = []
    const [first, second, third] = [1, 2, 3].map(id => queueRequest('folders', undefined, () => started.push(id)))

    expect(started).toEqual([1, 2])
    expect(getBrowseRequestBudgetSnapshot().inflight.folders).toBe(2)
    expect(getBrowseRequestBudgetSnapshot().queued.folders).toBe(1)

    first.resolve(11)
    await expect(first.promise).resolves.toBe(11)
    await Promise.resolve()

    expect(started).toEqual([1, 2, 3])
    expect(getBrowseRequestBudgetSnapshot().inflight.folders).toBe(2)
    expect(getBrowseRequestBudgetSnapshot().queued.folders).toBe(0)

    second.resolve(22)
    third.resolve(33)
    await expect(second.promise).resolves.toBe(22)
    await expect(third.promise).resolves.toBe(33)

    const snapshot = getBrowseRequestBudgetSnapshot()
    expect(snapshot.inflight.folders).toBe(0)
    expect(snapshot.peakInflight.folders).toBe(2)
  })

  it('prioritizes the active photo, then visible photos, then the newest nearby rows', async () => {
    const { started, load, release } = thumbnailBatch()
    const near = load('one row away', 'adjacent')
    const previous = load('previous', 'prefetch')
    const canceled = load('left the window', 'prefetch')
    const visible = Array.from({ length: 8 }, (_, i) => load(String(i), 'visible'))
    const active = load('active', 'demand')
    const next = load('next', 'prefetch')
    canceled.abort?.()
    await expect(canceled.promise).rejects.toMatchObject({ name: 'AbortError' })
    expect(started).toEqual(['active', '0', '1', '2', '3', '4'])
    const jump = load('jump', 'demand')
    release()
    await Promise.all([...visible, previous, next, active, jump, near].map(task => task.promise))
    expect(started).toEqual(['active', '0', '1', '2', '3', '4', 'jump', '5', '6', '7', 'one row away', 'next', 'previous'])
    expect(getBrowseRequestBudgetSnapshot().peakInflight.thumb).toBe(6)
  })

  it('keeps a viewport slot during fast motion and restores visible order when motion stops', async () => {
    const { started, load, release } = thumbnailBatch()
    const visible = Array.from({ length: 7 }, (_, i) => load(`visible-${i}`, 'visible'))
    const arriving = Array.from({ length: 7 }, (_, i) => load(`incoming-${i}`, 'incoming'))
    await Promise.resolve()
    expect(started).toEqual([
      'visible-0', 'incoming-6', 'incoming-5', 'incoming-4', 'incoming-3', 'incoming-2',
    ])
    const target = load('destination', 'demand')
    for (const row of arriving) row.prioritize?.('prefetch', true)
    release()
    await Promise.all([...visible, ...arriving, target].map(task => task.promise))
    expect(started.slice(6)).toEqual([
      'destination', 'visible-1', 'visible-2', 'visible-3', 'visible-4', 'visible-5', 'visible-6',
      'incoming-0', 'incoming-1',
    ])
  })

  it('counts the current viewport even when an active transfer scrolls out', async () => {
    const { started, load, release } = thumbnailBatch()
    const incoming = deferred<void>()
    const outgoing = load('outgoing', 'visible')
    const current = load('current', 'visible')
    const arriving = Array.from({ length: 7 }, (_, i) =>
      load('incoming-' + i, 'incoming', i === 6 ? incoming : undefined),
    )
    await Promise.resolve()
    outgoing.prioritize?.('prefetch', true)
    incoming.resolve()
    await arriving[6].promise
    release()
    await Promise.all([outgoing, current, ...arriving].map(task => task.promise))
    expect(started[6]).toBe('current')
  })

  it('cancels queued and in-flight endpoint requests', async () => {
    const abort = vi.fn()
    const tasks = Array.from({ length: 4 }, () =>
      runWithRequestBudget('file', () => ({ promise: new Promise<void>(() => {}), abort })),
    )

    expect(getBrowseRequestBudgetSnapshot().inflight.file).toBe(3)
    expect(getBrowseRequestBudgetSnapshot().queued.file).toBe(1)

    cancelBrowseRequests(['file'])

    for (const task of tasks) await expect(task.promise).rejects.toMatchObject({ name: 'AbortError' })
    expect(abort).toHaveBeenCalledTimes(3)
    const snapshot = getBrowseRequestBudgetSnapshot()
    expect(snapshot.inflight.file).toBe(0)
    expect(snapshot.queued.file).toBe(0)
  })
})
