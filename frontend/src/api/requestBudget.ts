import type { BrowseEndpoint, BrowseRequestBudgetSnapshot, RequestPriority } from '../lib/browseHotpath'
import { reportBrowseRequestBudget } from '../lib/browseHotpath'
import { permitsExtraTransfers, watchThumbnailTransfers } from './thumbnailTiming'

type BudgetTask<T> = {
  promise: Promise<T>
  abort?: () => void
  prioritize?: (priority: RequestPriority, allowDemotion?: boolean) => void
}

type BudgetFactory<T> = (priority: RequestPriority) => BudgetTask<T>

type QueueEntry = {
  id: number
  facet: boolean
  leadUntil?: number
  priority: RequestPriority
  start: (priority: RequestPriority) => void
  reject: (reason?: unknown) => void
}

type ActiveEntry = {
  priority: RequestPriority
  abort?: () => void
  reject: (reason?: unknown) => void
}

type EndpointState = {
  inflight: Map<number, ActiveEntry>
  queued: QueueEntry[]
  peakInflight: number
  drainScheduled?: boolean
}

const ENDPOINTS: BrowseEndpoint[] = ['folders', 'thumb', 'file']
const PRIORITY_ORDER: Record<RequestPriority, number> = { demand: 0, visible: 1, incoming: 2, adjacent: 3, prefetch: 4 }

const THUMBNAIL_WORKERS = 4
const INCOMING_PRIORITY_MS = 75
const DEFAULT_LIMITS: Record<BrowseEndpoint, number> = {
  folders: 2,
  thumb: 6,
  file: 3,
}

let nextTaskId = 1

const endpointState: Record<BrowseEndpoint, EndpointState> = {
  folders: { inflight: new Map(), queued: [], peakInflight: 0 },
  thumb: { inflight: new Map(), queued: [], peakInflight: 0 },
  file: { inflight: new Map(), queued: [], peakInflight: 0 },
}

let liveRemote = false
let thumbnailTiming: ReturnType<typeof watchThumbnailTransfers>
let costlyReads = 0
let sawDelay = false

export function hasSlowThumbnails() {
  return sawDelay && costlyReads >= 4
}

// A cache hit can end a slow batch halfway through a gesture. Keep its
// lead while the connection permits, but always honor a new data limit.
export function shouldExtendThumbnailLead(extended = false) {
  return !liveRemote && (extended || thumbnailTiming?.serverBound() === true) && permitsExtraTransfers()
}

function resetRemoteReads() {
  costlyReads = 0
  sawDelay = false
}

// Require a batch of costly source reads, including a delay long enough
// to cross half the lookahead window. One quick hit restores lookahead.
function reportWork(ms: number) {
  if (ms < 150) return resetRemoteReads()
  costlyReads++
  sawDelay ||= ms >= 350
}

function releaseThumbnailTiming() {
  thumbnailTiming?.disconnect()
  thumbnailTiming = undefined
}

export function setLiveRemoteThumbnails(connected: boolean) {
  if (liveRemote === connected) return
  liveRemote = connected
  resetRemoteReads()
  const { inflight, queued } = endpointState.thumb
  if (thumbnailTiming) thumbnailTiming.setLiveRemote(connected)
  else if (connected && (inflight.size || queued.length)) thumbnailTiming = watchThumbnailTransfers(true, reportWork)
}

function baseLimit(endpoint: BrowseEndpoint) {
  // Of six usual HTTP/1.1 connections, leave one for live events and
  // one to open a photo, read metadata or save an edit.
  if (endpoint === 'thumb' && liveRemote && thumbnailTiming?.serverBound()) return THUMBNAIL_WORKERS
  return DEFAULT_LIMITS[endpoint]
}

function isPrefetch(priority?: RequestPriority) {
  return priority === 'adjacent' || priority === 'prefetch'
}

function limitFor(endpoint: BrowseEndpoint) {
  if (endpoint === 'folders') {
    const { inflight, queued } = endpointState.folders
    // A page, sort distribution and two panel batches can share one
    // analysis. Allow the counts to travel with the page, keeping the
    // normal two-request limit for pagination and folder traversal.
    return queued[0]?.facet ? 4 : Math.max(DEFAULT_LIMITS.folders, inflight.size)
  }
  if (endpoint !== 'thumb') return DEFAULT_LIMITS[endpoint]
  const { queued, inflight } = endpointState.thumb
  // At speed, keep one incoming transfer to discover cached photos ahead.
  // Explicit destinations and settled photos always get the normal budget.
  if (hasSlowThumbnails() && queued[0]?.priority === 'incoming') return Math.max(1, inflight.size)
  // Don't let speculation overtake the last visible row on a busy
  // server. Focused destinations still have the full request budget.
  if (queued[0]?.priority !== 'demand' && shouldExtendThumbnailLead()
    && (isPrefetch(queued[0]?.priority) || queued.some(task => task.priority === 'incoming'))) {
    return Math.max(THUMBNAIL_WORKERS, inflight.size)
  }
  if (thumbnailTiming?.mayExpand() && queued.some(task => task.priority === 'incoming')) return 10
  return Math.max(baseLimit(endpoint), inflight.size)
}

function makeAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('request aborted', 'AbortError')
  }
  const error = new Error('request aborted')
  error.name = 'AbortError'
  return error
}

function snapshotCounts(): BrowseRequestBudgetSnapshot {
  return {
    limits: {
      ...DEFAULT_LIMITS,
      folders: limitFor('folders'),
      thumb: limitFor('thumb'),
    },
    inflight: {
      folders: endpointState.folders.inflight.size,
      thumb: endpointState.thumb.inflight.size,
      file: endpointState.file.inflight.size,
    },
    queued: {
      folders: endpointState.folders.queued.length,
      thumb: endpointState.thumb.queued.length,
      file: endpointState.file.queued.length,
    },
    peakInflight: {
      folders: endpointState.folders.peakInflight,
      thumb: endpointState.thumb.peakInflight,
      file: endpointState.file.peakInflight,
    },
    updatedAtMs: Date.now(),
  }
}

function publishSnapshot(): void {
  reportBrowseRequestBudget(snapshotCounts())
}

export function initializeBrowseRequestBudgetTelemetry(): void {
  publishSnapshot()
}

function nextRequest(state: EndpointState) {
  // At speed an outgoing photo can leave before its transfer completes.
  // Keep a slot for the current viewport and let incoming rows use the
  // others. An explicit destination always gets the next free slot.
  if (state.queued[0].priority === 'visible' && Array.from(state.inflight.values()).some(
    active => active.priority === 'demand' || active.priority === 'visible',
  )) {
    const incoming = state.queued.findIndex(entry => entry.priority === 'incoming')
    if (incoming >= 0 && (state.queued[incoming].leadUntil ?? Infinity) > performance.now()) {
      return state.queued.splice(incoming, 1)[0]
    }
  }
  return state.queued.shift()
}

function drainQueue(endpoint: BrowseEndpoint): void {
  const state = endpointState[endpoint]
  while (state.queued.length && state.inflight.size < limitFor(endpoint)) {
    const next = nextRequest(state)
    if (!next) break
    next.start(next.priority)
  }
  if (endpoint === 'thumb' && !state.inflight.size && !state.queued.length) releaseThumbnailTiming()
}

// A render can cancel, demote and focus several photos. Recheck capacity
// once against the final queue, even when its first item hasn't changed.
function deferDrain(endpoint: BrowseEndpoint) {
  const state = endpointState[endpoint]
  if (state.drainScheduled) return
  state.drainScheduled = true
  queueMicrotask(() => {
    state.drainScheduled = false
    drainQueue(endpoint)
  })
}

function enqueue(queue: QueueEntry[], entry: QueueEntry, position: 'first' | 'last'): void {
  // A gesture can end while the decoders are busy. Give incoming rows
  // a short head start, then refill the viewport on the next free slot.
  if (entry.priority === 'incoming') {
    entry.leadUntil = shouldExtendThumbnailLead() ? performance.now() + INCOMING_PRIORITY_MS : undefined
  }
  const rank = PRIORITY_ORDER[entry.priority]
  const before = queue.findIndex(other =>
    PRIORITY_ORDER[other.priority] > rank || (position === 'first' && other.priority === entry.priority),
  )
  queue.splice(before < 0 ? queue.length : before, 0, entry)
}

export function runWithRequestBudget<T>(
  kind: BrowseEndpoint | 'facets',
  factory: BudgetFactory<T>,
  priority: RequestPriority = 'demand',
): BudgetTask<T> {
  const endpoint = kind === 'facets' ? 'folders' : kind
  const state = endpointState[endpoint]
  if (endpoint === 'thumb' && !state.inflight.size && !state.queued.length) {
    thumbnailTiming ??= watchThumbnailTransfers(liveRemote, reportWork)
  }
  const taskId = nextTaskId
  nextTaskId += 1
  let settled = false
  let started = false
  let activeEntry: ActiveEntry | null = null

  const promise = new Promise<T>((resolve, reject) => {
    const finish = () => {
      if (!started) return
      started = false
      state.inflight.delete(taskId)
      drainQueue(endpoint)
      publishSnapshot()
    }

    const start = (currentPriority: RequestPriority) => {
      if (settled || started) return
      started = true
      let scheduled: BudgetTask<T>
      try {
        scheduled = factory(currentPriority)
      } catch (error) {
        settled = true
        finish()
        reject(error)
        return
      }

      activeEntry = {
        priority: currentPriority,
        abort: scheduled.abort,
        reject,
      }
      state.inflight.set(taskId, activeEntry)
      state.peakInflight = Math.max(state.peakInflight, state.inflight.size)
      publishSnapshot()

      scheduled.promise.then(
        (value) => {
          if (settled) return
          settled = true
          finish()
          resolve(value)
        },
        (error) => {
          if (settled) return
          settled = true
          finish()
          reject(error)
        },
      )
    }

    if (priority === 'demand' && state.inflight.size < baseLimit(endpoint)) {
      start(priority)
      return
    }

    // Newly arriving rows precede old ones. Viewer files are already
    // requested nearest first, so preserve that order within the priority.
    const spare = endpoint === 'thumb' && (isPrefetch(priority) || priority === 'incoming')
    enqueue(state.queued, { id: taskId, facet: kind === 'facets', priority, start, reject }, spare ? 'first' : 'last')
    if (endpoint === 'thumb' || state.queued.length === 1) deferDrain(endpoint)
    publishSnapshot()
  })

  const abort = () => {
    if (settled) return
    settled = true
    if (started) {
      state.inflight.delete(taskId)
      if (activeEntry?.abort) {
        try {
          activeEntry.abort()
        } catch {
          // Ignore abort errors.
        }
      }
      activeEntry?.reject(makeAbortError())
      // A grid or viewer can release active and queued images together.
      // Let queued cancellations finish before starting another transport.
      if (endpoint === 'folders') drainQueue(endpoint)
      else deferDrain(endpoint)
      publishSnapshot()
      return
    }

    const queueIndex = state.queued.findIndex((entry) => entry.id === taskId)
    if (queueIndex >= 0) {
      const [queued] = state.queued.splice(queueIndex, 1)
      queued.reject(makeAbortError())
      if (endpoint === 'thumb') deferDrain(endpoint)
      publishSnapshot()
    }
  }

  // Count an active transfer against the viewport it currently belongs to.
  // A second consumer (e.g. Inspector) can still need its higher priority.
  const prioritize = (next: RequestPriority, allowDemotion = false) => {
    if (settled) return
    const index = started ? -1 : state.queued.findIndex(entry => entry.id === taskId)
    const entry = activeEntry ?? state.queued[index]
    if (!entry) return
    if (next !== 'demand' && entry.priority === next) return
    if (!allowDemotion && PRIORITY_ORDER[next] > PRIORITY_ORDER[entry.priority]) return
    entry.priority = next
    if (started) return
    // During a held arrow, the newest visible row will stay in view longest.
    const [waiting] = state.queued.splice(index, 1)
    enqueue(state.queued, waiting, next === 'prefetch' ? 'last' : 'first')
    if (endpoint === 'thumb') deferDrain(endpoint)
  }
  return { promise, abort, prioritize }
}

export function cancelBrowseRequests(endpoints: readonly BrowseEndpoint[] = ENDPOINTS): void {
  for (const endpoint of endpoints) {
    if (endpoint === 'thumb') {
      releaseThumbnailTiming()
      resetRemoteReads()
    }
    const state = endpointState[endpoint]
    for (const active of Array.from(state.inflight.values())) {
      if (active.abort) {
        try {
          active.abort()
        } catch {
          // Ignore abort errors.
        }
      }
      active.reject(makeAbortError())
    }
    state.inflight.clear()
    const queued = state.queued.splice(0, state.queued.length)
    for (const entry of queued) {
      entry.reject(makeAbortError())
    }
  }
  publishSnapshot()
}

export function getBrowseRequestBudgetSnapshot(): BrowseRequestBudgetSnapshot {
  return snapshotCounts()
}

export function resetBrowseRequestBudgetForTests(): void {
  releaseThumbnailTiming()
  liveRemote = false
  resetRemoteReads()
  nextTaskId = 1
  for (const endpoint of ENDPOINTS) {
    const state = endpointState[endpoint]
    state.inflight.clear()
    state.queued = []
    state.peakInflight = 0
  }
  publishSnapshot()
}
