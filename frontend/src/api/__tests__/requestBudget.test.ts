import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  cancelBrowseRequests,
  getBrowseRequestBudgetSnapshot,
  hasSlowThumbnails,
  resetBrowseRequestBudgetForTests,
  runWithRequestBudget,
  setLiveRemoteThumbnails,
} from '../requestBudget'

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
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

beforeEach(() => {
  resetBrowseRequestBudgetForTests()
})

afterEach(() => {
  cancelBrowseRequests()
  resetBrowseRequestBudgetForTests()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  delete (globalThis as { window?: unknown }).window
})

type EndpointName = 'folders' | 'thumb' | 'file'
type EndpointRun = {
  endpoint: EndpointName
  deferred: ReturnType<typeof createDeferred<number>>
  task: ReturnType<typeof runWithRequestBudget<number>>
}

describe('browse request budget', () => {
  it('leaves room for opening a photo during cold HTTP/1.1 reads without cancelling the first grid', async () => {
    const { report, disconnect } = observeTransfers()
    vi.stubGlobal('navigator', {})
    const starts: number[] = []
    const load = (id: number, priority: 'visible' | 'demand') => {
      const deferred = createDeferred<number>()
      const task = runWithRequestBudget('thumb', () => {
        starts.push(id)
        return deferred
      }, priority)
      return { deferred, done: task.promise }
    }
    const photos = Array.from({ length: 10 }, (_, i) => load(i, 'visible'))
    await Promise.resolve()
    expect(starts).toEqual([0, 1, 2, 3, 4, 5])

    // The event stream can open after the gallery. Network hints are optional.
    setLiveRemoteThumbnails(true)
    report([cold])
    for (const photo of photos.slice(0, 2)) photo.deferred.resolve(1)
    await Promise.all(photos.slice(0, 2).map(photo => photo.done))
    const focus = load(10, 'demand')
    expect(getBrowseRequestBudgetSnapshot().inflight.thumb).toBe(4)
    photos[2].deferred.resolve(1)
    await photos[2].done
    expect(starts).toEqual([0, 1, 2, 3, 4, 5, 10])

    report([{ ...cold, serverTiming: [{ name: 'thumbnail', duration: 2 }] }])
    focus.deferred.resolve(1)
    await focus.done
    expect(getBrowseRequestBudgetSnapshot().inflight.thumb).toBe(6)
    for (const photo of photos) photo.deferred.resolve(1)
    await Promise.all(photos.map(photo => photo.done))
    expect(starts.slice(7)).toEqual([6, 7, 8, 9])
    expect(disconnect).toHaveBeenCalledOnce()
  })

  it('reserves only on measured server-bound HTTP/1.1 work in the current live remote gallery', async () => {
    const { report } = observeTransfers()
    vi.stubGlobal('navigator', { connection: { effectiveType: '4g', saveData: false } })
    const pending = createDeferred<number>()
    const task = runWithRequestBudget('thumb', () => pending)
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
    pending.resolve(1)
    await task.promise
  })

  it('keeps one moving read on a slow origin, then immediately admits focus and the settled viewport', async () => {
    const { report } = observeTransfers()
    vi.stubGlobal('navigator', {})
    setLiveRemoteThumbnails(true)
    const initial = createDeferred<number>()
    const first = runWithRequestBudget('thumb', () => initial)
    const ordinary = {
      ...cold, responseStart: 220, responseEnd: 240, serverTiming: [{ name: 'thumbnail', duration: 200 }],
    }
    report(Array(6).fill(ordinary))
    expect(hasSlowThumbnails()).toBe(false)
    report([{ ...cold, transferSize: 0 }, ordinary, cold, ordinary])
    expect(hasSlowThumbnails()).toBe(false)
    report([ordinary])
    expect(hasSlowThumbnails()).toBe(true)
    initial.resolve(1)
    await first.promise

    // Let the initial grid drain before scrolling. All moving cards stay
    // subscribed, so a focus change or a stop can reuse their requests.
    const started: number[] = []
    const photos = Array.from({ length: 8 }, (_, i) => {
      const deferred = createDeferred<number>()
      const task = runWithRequestBudget('thumb', () => {
        started.push(i)
        return deferred
      }, 'incoming')
      return { deferred, task }
    })
    await Promise.resolve()
    expect(started).toEqual([7])
    photos[1].task.prioritize?.('demand')
    await Promise.resolve()
    expect(started).toEqual([7, 1])
    for (const photo of photos) photo.task.prioritize?.('visible')
    await Promise.resolve()
    expect(started).toHaveLength(6)
    expect(new Set(started).size).toBe(6)
    for (const photo of photos) photo.deferred.resolve(1)
    await Promise.all(photos.map(({ task }) => task.promise))
    expect(new Set(started).size).toBe(8)
    cancelBrowseRequests(['thumb'])
    expect(hasSlowThumbnails()).toBe(false)
  })

  it('restores lookahead on a warm or network-bound response and forgets the old source', async () => {
    const { report } = observeTransfers()
    vi.stubGlobal('navigator', {})
    setLiveRemoteThumbnails(true)
    const pending = createDeferred<number>()
    const task = runWithRequestBudget('thumb', () => pending)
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
    pending.resolve(1)
    await task.promise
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
    const queued = (priority: 'incoming' | 'visible') => {
      const deferred = createDeferred<number>()
      const task = runWithRequestBudget('thumb', () => deferred, priority)
      return { deferred, done: task.promise.catch(() => {}) }
    }
    const snapshot = getBrowseRequestBudgetSnapshot
    const visible = Array.from({ length: 8 }, () => queued('visible'))
    await Promise.resolve()
    report(Array(6).fill(response))
    expect(snapshot().limits.thumb).toBe(6)
    const arrivals = Array.from({ length: 12 }, () => queued('incoming'))
    expect(snapshot().limits.thumb).toBe(10)
    visible[0].deferred.resolve(1)
    await visible[0].done
    expect(snapshot().inflight.thumb).toBe(10)

    // A bandwidth drop drains the extra slots without cancelling any work.
    report([{ ...response, responseEnd: 390 }])
    for (const transfer of [...visible, ...arrivals]) transfer.deferred.resolve(1)
    await Promise.all([...visible, ...arrivals].map(run => run.done))
    expect(disconnect).toHaveBeenCalledOnce()
    expect(snapshot().limits.thumb).toBe(6)
    const next = Array.from({ length: 12 }, () => queued('incoming'))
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
    await Promise.all(next.map(run => run.done))
    expect(disconnect).toHaveBeenCalledTimes(2)
  })

  it('does not publish browser globals during module import', async () => {
    vi.resetModules()
    const windowStub: Window = {} as Window
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: windowStub,
    })

    await import('../requestBudget')

    expect(windowStub.__lensletBrowseHotpath).toBeUndefined()
  })

  it('publishes default counters when telemetry is explicitly initialized', async () => {
    vi.resetModules()
    const windowStub: Window = {} as Window
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: windowStub,
    })
    const budget = await import('../requestBudget')

    budget.initializeBrowseRequestBudgetTelemetry()

    expect(windowStub.__lensletBrowseHotpath?.requestBudget).toMatchObject({
      limits: { folders: 2, thumb: 6, file: 3 },
      inflight: { folders: 0, thumb: 0, file: 0 },
      queued: { folders: 0, thumb: 0, file: 0 },
    })
  })

  it('keeps endpoint peaks within configured limits', async () => {
    const endpoints = [
      { name: 'folders' as const, limit: 2 },
      { name: 'thumb' as const, limit: 6 },
      { name: 'file' as const, limit: 3 },
    ]
    const runs: EndpointRun[] = []

    for (const endpoint of endpoints) {
      for (let idx = 0; idx < endpoint.limit + 1; idx += 1) {
        const deferred = createDeferred<number>()
        const task = runWithRequestBudget(endpoint.name, () => ({ promise: deferred.promise }))
        runs.push({ endpoint: endpoint.name, deferred, task })
      }
    }

    const queuedSnapshot = getBrowseRequestBudgetSnapshot()
    expect(queuedSnapshot.inflight).toEqual({ folders: 2, thumb: 6, file: 3 })
    expect(queuedSnapshot.queued).toEqual({ folders: 1, thumb: 1, file: 1 })

    for (const endpoint of endpoints) {
      const endpointRuns = runs.filter((run) => run.endpoint === endpoint.name)
      endpointRuns[0].deferred.resolve(1)
      await expect(endpointRuns[0].task.promise).resolves.toBe(1)
    }
    await Promise.resolve()

    for (const run of runs.slice(1)) {
      run.deferred.resolve(2)
    }
    await Promise.all(runs.slice(1).map((run) => run.task.promise))

    const snapshot = getBrowseRequestBudgetSnapshot()
    expect(snapshot.peakInflight).toEqual({ folders: 2, thumb: 6, file: 3 })
    expect(snapshot.inflight).toEqual({ folders: 0, thumb: 0, file: 0 })
    expect(snapshot.queued).toEqual({ folders: 0, thumb: 0, file: 0 })
  })

  it('admits chart batches alongside the page without expanding background pagination', async () => {
    const started: number[] = []
    const requests = ['folders', 'facets', 'facets', 'facets', 'facets', 'folders'] as const
    const work = requests.map(() => createDeferred<number>())
    const tasks = requests.map((kind, index) => runWithRequestBudget(kind, () => {
      started.push(index)
      return { promise: work[index].promise }
    }, index === 5 ? 'visible' : 'demand'))
    await Promise.resolve()
    expect(started).toEqual([0, 1, 2, 3])
    tasks[4].abort?.()
    await expect(tasks[4].promise).rejects.toMatchObject({ name: 'AbortError' })
    for (const i of [1, 2]) {
      work[i].resolve(i)
      await tasks[i].promise
    }
    expect(started).toEqual([0, 1, 2, 3])
    work[3].resolve(3)
    await tasks[3].promise
    expect(started).toEqual([0, 1, 2, 3, 5])
    for (const i of [0, 5]) {
      work[i].resolve(i)
      await tasks[i].promise
    }
    expect(getBrowseRequestBudgetSnapshot().limits.folders).toBe(2)
  })

  it('enforces endpoint in-flight caps and queues overflow', async () => {
    const started: number[] = []
    const d1 = createDeferred<number>()
    const d2 = createDeferred<number>()
    const d3 = createDeferred<number>()

    const r1 = runWithRequestBudget('folders', () => {
      started.push(1)
      return { promise: d1.promise }
    })
    const r2 = runWithRequestBudget('folders', () => {
      started.push(2)
      return { promise: d2.promise }
    })
    const r3 = runWithRequestBudget('folders', () => {
      started.push(3)
      return { promise: d3.promise }
    })

    expect(started).toEqual([1, 2])
    expect(getBrowseRequestBudgetSnapshot().inflight.folders).toBe(2)
    expect(getBrowseRequestBudgetSnapshot().queued.folders).toBe(1)

    d1.resolve(11)
    await expect(r1.promise).resolves.toBe(11)
    await Promise.resolve()

    expect(started).toEqual([1, 2, 3])
    expect(getBrowseRequestBudgetSnapshot().inflight.folders).toBe(2)
    expect(getBrowseRequestBudgetSnapshot().queued.folders).toBe(0)

    d2.resolve(22)
    d3.resolve(33)
    await expect(r2.promise).resolves.toBe(22)
    await expect(r3.promise).resolves.toBe(33)

    const snapshot = getBrowseRequestBudgetSnapshot()
    expect(snapshot.inflight.folders).toBe(0)
    expect(snapshot.peakInflight.folders).toBe(2)
  })

  it('prioritizes the active photo, then visible photos, then the newest nearby rows', async () => {
    const started: string[] = []
    const firstBatch = createDeferred<void>()
    const load = (name: string, priority: 'demand' | 'visible' | 'prefetch') =>
      runWithRequestBudget('thumb', () => {
        started.push(name)
        return { promise: firstBatch.promise }
      }, priority)

    const previous = load('previous', 'prefetch')
    const canceled = load('left the window', 'prefetch')
    const visible = Array.from({ length: 8 }, (_, i) => load(String(i), 'visible'))
    const active = load('active', 'demand')
    const next = load('next', 'prefetch')
    canceled.abort?.()
    await expect(canceled.promise).rejects.toMatchObject({ name: 'AbortError' })
    expect(started).toEqual(['active', '0', '1', '2', '3', '4'])
    const jump = load('jump', 'demand')
    firstBatch.resolve()
    await Promise.all([...visible, previous, next, active, jump].map(task => task.promise))
    expect(started).toEqual(['active', '0', '1', '2', '3', '4', 'jump', '5', '6', '7', 'next', 'previous'])
    expect(getBrowseRequestBudgetSnapshot().peakInflight.thumb).toBe(6)
  })

  it('keeps a viewport slot during fast motion and restores visible order when motion stops', async () => {
    const started: string[] = []
    const batch = createDeferred<void>()
    const load = (name: string, priority: 'visible' | 'incoming' | 'demand') =>
      runWithRequestBudget('thumb', () => {
        started.push(name)
        return { promise: batch.promise }
      }, priority)
    const visible = Array.from({ length: 7 }, (_, i) => load(`visible-${i}`, 'visible'))
    const arriving = Array.from({ length: 7 }, (_, i) => load(`incoming-${i}`, 'incoming'))
    await Promise.resolve()
    expect(started).toEqual([
      'visible-0', 'incoming-6', 'incoming-5', 'incoming-4', 'incoming-3', 'incoming-2',
    ])
    const target = load('destination', 'demand')
    for (const row of arriving) row.prioritize?.('prefetch', true)
    batch.resolve()
    await Promise.all([...visible, ...arriving, target].map(task => task.promise))
    expect(started.slice(6)).toEqual([
      'destination', 'visible-1', 'visible-2', 'visible-3', 'visible-4', 'visible-5', 'visible-6',
      'incoming-0', 'incoming-1',
    ])
  })

  it('counts the current viewport even when an active transfer scrolls out', async () => {
    const started: string[] = []
    const batch = createDeferred<void>()
    const release = createDeferred<void>()
    const load = (name: string, priority: 'visible' | 'incoming') =>
      runWithRequestBudget('thumb', () => {
        started.push(name)
        return { promise: name === 'incoming-6' ? release.promise : batch.promise }
      }, priority)
    const outgoing = load('outgoing', 'visible')
    const current = load('current', 'visible')
    const arriving = Array.from({ length: 7 }, (_, i) => load(`incoming-${i}`, 'incoming'))
    await Promise.resolve()
    outgoing.prioritize?.('prefetch', true)
    release.resolve()
    await arriving[6].promise
    batch.resolve()
    await Promise.all([outgoing, current, ...arriving].map(task => task.promise))
    expect(started[6]).toBe('current')
  })

  it('cancels queued and in-flight endpoint requests', async () => {
    const d1 = createDeferred<number>()
    const d2 = createDeferred<number>()
    const d3 = createDeferred<number>()
    const d4 = createDeferred<number>()
    const abortCalls = { count: 0 }

    const makeTask = (deferred: ReturnType<typeof createDeferred<number>>) => runWithRequestBudget('file', () => ({
      promise: deferred.promise,
      abort: () => {
        abortCalls.count += 1
      },
    }))

    const r1 = makeTask(d1)
    const r2 = makeTask(d2)
    const r3 = makeTask(d3)
    const r4 = makeTask(d4)

    expect(getBrowseRequestBudgetSnapshot().inflight.file).toBe(3)
    expect(getBrowseRequestBudgetSnapshot().queued.file).toBe(1)

    cancelBrowseRequests(['file'])

    await expect(r1.promise).rejects.toMatchObject({ name: 'AbortError' })
    await expect(r2.promise).rejects.toMatchObject({ name: 'AbortError' })
    await expect(r3.promise).rejects.toMatchObject({ name: 'AbortError' })
    await expect(r4.promise).rejects.toMatchObject({ name: 'AbortError' })

    expect(abortCalls.count).toBe(3)
    const snapshot = getBrowseRequestBudgetSnapshot()
    expect(snapshot.inflight.file).toBe(0)
    expect(snapshot.queued.file).toBe(0)
  })
})
