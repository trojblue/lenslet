export type BrowseEndpoint = 'folders' | 'thumb' | 'file'
export type RequestPriority = 'demand' | 'visible' | 'incoming' | 'adjacent' | 'prefetch'

type EndpointCounts = Record<BrowseEndpoint, number>

export type BrowseRequestBudgetSnapshot = {
  limits: EndpointCounts
  inflight: EndpointCounts
  queued: EndpointCounts
  peakInflight: EndpointCounts
  updatedAtMs: number
}

export type BrowseHotpathSnapshot = {
  firstGridItemLatencyMs: number | null
  firstGridItemPath: string | null
  firstThumbnailLatencyMs: number | null
  firstThumbnailPath: string | null
  requestBudget: BrowseRequestBudgetSnapshot | null
}

declare global {
  interface Window {
    __lensletBrowseHotpath?: BrowseHotpathSnapshot
  }
}

type Milestone = { path: string; latencyMs: number }
type BrowseLoad = {
  id: number
  startMs: number
  complete: boolean
  grid?: Milestone
  thumb?: Milestone
}

let load: BrowseLoad | undefined
let requestBudget: BrowseRequestBudgetSnapshot | null = null

function nowMs(): number {
  return globalThis.performance?.now?.() ?? Date.now()
}

function marker(id: number, event: string): string {
  return `lenslet:browse:${event}:${id}`
}

// Observers still receive every event. Keep only this load on the timeline
// and leave timings from other parts of the page untouched.
function clearPreviousLoad(): void {
  if (!load) return
  const { id } = load
  const timing = globalThis.performance
  try {
    timing?.clearMarks?.(marker(id, 'load:start'))
    timing?.clearMarks?.(marker(id, 'load:complete'))
    for (const event of ['first-grid', 'first-thumb']) {
      timing?.clearMarks?.(marker(id, event))
      timing?.clearMeasures?.(marker(id, event + '-latency'))
    }
  } catch {
    // Browsing also works with a partial User Timing implementation.
  }
}

function record(id: number, event: string, measure = false): void {
  const timing = globalThis.performance
  try {
    const name = marker(id, event)
    timing?.mark?.(name)
    if (measure) timing?.measure?.(marker(id, event + '-latency'), marker(id, 'load:start'), name)
  } catch {
    // The browser can discard a start mark before a measurement.
  }
}

function publish(): void {
  if (typeof window !== 'undefined') window.__lensletBrowseHotpath = getBrowseHotpathSnapshot()
}

export function getBrowseHotpathSnapshot(): BrowseHotpathSnapshot {
  return {
    firstGridItemLatencyMs: load?.grid?.latencyMs ?? null,
    firstGridItemPath: load?.grid?.path ?? null,
    firstThumbnailLatencyMs: load?.thumb?.latencyMs ?? null,
    firstThumbnailPath: load?.thumb?.path ?? null,
    requestBudget: requestBudget ? { ...requestBudget } : null,
  }
}

export function reportBrowseRequestBudget(snapshot: BrowseRequestBudgetSnapshot): void {
  requestBudget = { ...snapshot }
  publish()
}

export function startBrowseLoad(requestId: number): void {
  clearPreviousLoad()
  load = { id: requestId, startMs: nowMs(), complete: false }
  record(requestId, 'load:start')
  publish()
}

export function completeBrowseLoad(requestId: number): void {
  if (!load || load.id !== requestId || load.complete) return
  load.complete = true
  record(requestId, 'load:complete')
}

function recordFirst(kind: 'grid' | 'thumb', path: string): void {
  if (!load || load[kind]) return
  load[kind] = { path, latencyMs: Math.round(Math.max(0, nowMs() - load.startMs)) }
  record(load.id, `first-${kind}`, true)
  publish()
}

export function waitingForGrid(): boolean {
  return !!load && !load.grid
}

export function markFirstGridItemVisible(path: string): void {
  recordFirst('grid', path)
}

export function markFirstThumbnailRendered(path: string): void {
  if (load?.grid) recordFirst('thumb', path)
}

export function resetBrowseHotpathForTests(): void {
  clearPreviousLoad()
  load = undefined
  requestBudget = null
  publish()
}
