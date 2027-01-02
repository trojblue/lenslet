import { labelPersistenceTracker } from '../../api/labelPersistence'
import { createFieldRecord } from '../../lib/metrics'
import { addedPaths } from '../../lib/paths'
import type { BrowseItemPayload, BrowseWindowProjection, StarRating } from '../../lib/types'

const BROWSE_ENTITY_MAX_UNREFERENCED = 2_000
const BROWSE_ENTITY_UNREFERENCED_TTL_MS = 5 * 60_000

/** Merge the projections in order. Later groups own overlapping paths. */
export function indexBrowseItems(...groups: (readonly BrowseItemPayload[])[]): ReadonlyMap<string, BrowseItemPayload> {
  const byPath = new Map<string, BrowseItemPayload>()
  let previous: readonly BrowseItemPayload[] | undefined
  for (const items of groups) {
    if (items === previous) continue
    for (const item of items) byPath.set(item.path, item)
    previous = items
  }
  return byPath
}

export type BrowseEntityPatch = {
  path: string
  version?: number
  star?: StarRating
  notes?: string | null
  tags?: string[]
  metrics?: Record<string, number | null> | null
}

export type BrowseEntityPatchOptions = {
  replaceMutableMetrics?: boolean
}

export function patchBrowseEntity(
  current: BrowseItemPayload,
  patch: BrowseEntityPatch,
  options: BrowseEntityPatchOptions = {},
): BrowseItemPayload {
  let next = current
  if (patch.version !== undefined && current.version !== patch.version) {
    next = { ...next, version: patch.version }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'star') && current.star !== patch.star) {
    next = { ...next, star: patch.star ?? null }
  }
  if (patch.notes !== undefined && current.notes !== patch.notes) {
    next = { ...next, notes: patch.notes ?? '' }
  }
  if (patch.tags && (
    patch.tags.length !== current.tags?.length
    || patch.tags.some((tag, index) => tag !== current.tags?.[index])
  )) {
    next = { ...next, tags: patch.tags }
  }
  if (patch.metrics === undefined) return next

  const incoming = patch.metrics ?? {}
  const owned = new Set(current.mutable_metric_keys ?? [])
  const metrics = createFieldRecord(current.metrics)
  if (options.replaceMutableMetrics) {
    for (const key of owned) delete metrics[key]
    owned.clear()
  }
  for (const [key, value] of Object.entries(incoming)) {
    if (value == null) {
      delete metrics[key]
      owned.delete(key)
    } else {
      metrics[key] = value
      owned.add(key)
    }
  }
  return {
    ...next,
    metrics: Object.keys(metrics).length ? metrics : undefined,
    mutable_metric_keys: Array.from(owned).sort(),
  }
}

export type BrowseSubscription = {
  paths: Set<string>
  notify?: (changed: string[]) => void
}

type RatingDraft = {
  star: StarRating
  source?: BrowseItemPayload
  presented?: BrowseItemPayload
}

export type BrowseEntityRequest = {
  bootEpoch: string | null
  sequence: number
  mutationVersion: number
  projection: BrowseWindowProjection | 'complete'
}

type MutableFieldVersions = {
  version?: number
  star?: number
  notes?: number
  tags?: number
  metrics?: number
}

type PageEdits = Map<string, { patch: BrowseEntityPatch; options: BrowseEntityPatchOptions }>

export class BrowseEntityStore {
  private readonly entities = new Map<string, BrowseItemPayload>()
  private readonly pendingPages = new Set<PageEdits>()
  private readonly ratings = new Map<string, RatingDraft>()
  private readonly changedRatings = new Set<string>()
  private readonly subscriptions = new Set<BrowseSubscription>()
  private readonly unreferencedAt = new Map<string, number>()
  private readonly lastRequest = new Map<string, BrowseEntityRequest>()
  private readonly mutableFieldVersions = new Map<string, MutableFieldVersions>()
  private nextRequestSequence = 0
  private mutationVersion = 0
  private notificationRevision = 0

  constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly maxUnreferenced = BROWSE_ENTITY_MAX_UNREFERENCED,
    private readonly unreferencedTtlMs = BROWSE_ENTITY_UNREFERENCED_TTL_MS,
  ) {}

  // A page can already contain an edit whose live event is still in
  // transit. Never compare revisions across a server restart.
  versionAt(path: string, bootEpoch: string): number | undefined {
    if (this.lastRequest.get(path)?.bootEpoch === bootEpoch) return this.entities.get(path)?.version
  }

  get(path: string): BrowseItemPayload | undefined {
    const item = this.entities.get(path)
    if (!item || !this.ratings.size) return item
    const draft = this.ratings.get(path)
    if (!draft || item.star === draft.star) return item
    if (draft.source !== item) {
      draft.source = item
      draft.presented = { ...item, star: draft.star }
    }
    return draft.presented
  }

  // Keep the acknowledged entity intact. An earlier save, a newly loaded
  // page or a peer edit can advance it while a newer rating is pending.
  // Only the edit queue starts and retires these projections.
  setPendingRating(path: string, star: StarRating | undefined): void {
    if (this.ratings.get(path)?.star === star) return
    const previous = this.get(path)?.star
    if (star === undefined) this.ratings.delete(path)
    else this.ratings.set(path, { star })

    if (previous === this.get(path)?.star) return
    // A bulk edit registers every path synchronously. Wake each view once
    // with the complete selection, before the next paint.
    if (!this.changedRatings.size) {
      queueMicrotask(() => {
        const paths = [...this.changedRatings]
        this.changedRatings.clear()
        this.notify(paths)
      })
    }
    this.changedRatings.add(path)
  }

  beginRequest(
    projection: BrowseEntityRequest['projection'] = { metric_keys: [], categorical_keys: [] },
  ): BrowseEntityRequest {
    this.nextRequestSequence += 1
    return {
      bootEpoch: labelPersistenceTracker.snapshot().bootEpoch,
      sequence: this.nextRequestSequence,
      mutationVersion: this.mutationVersion,
      projection,
    }
  }

  // A peer can edit a photo before its first page arrives. Keep just the
  // latest snapshot for the lifetime of that read, without reloading the
  // earlier pages of an order that is unaffected by the edit.
  async withLiveEdits<T extends { items: BrowseItemPayload[] }>(pending: Promise<T>): Promise<T> {
    const edits: PageEdits = new Map()
    this.pendingPages.add(edits)
    try {
      const page = await pending
      if (!edits.size) return page
      const items = page.items.map(item => {
        const edit = edits.get(item.path)
        if (!edit || (edit.patch.version ?? 0) < (item.version ?? 0)) return item
        return patchBrowseEntity(item, edit.patch, edit.options)
      })
      return { ...page, items }
    } finally {
      this.pendingPages.delete(edits)
    }
  }

  ingest(
    items: readonly BrowseItemPayload[],
    request: BrowseEntityRequest = this.beginRequest(),
  ): string[] {
    const byPath = new Map<string, BrowseItemPayload>()
    for (const item of items) {
      if (item.path) byPath.set(item.path, item)
    }
    const changed: string[] = []
    for (const path of Array.from(byPath.keys()).sort()) {
      const current = this.entities.get(path)
      const fieldVersions = this.mutableFieldVersions.get(path)
      const incoming = byPath.get(path)!
      const latest = this.lastRequest.get(path)
      let next = incoming
      if (latest && latest.sequence > request.sequence) {
        if (request.projection !== 'complete' || latest.projection === 'complete' || !current) continue
        // A narrower refresh can finish during a similarity search. Keep its
        // newer values and removals, filling only the fields it did not own.
        next = mergeProjectedBrowseEntity(incoming, current, latest.projection)
      } else {
        if (current && request.projection !== 'complete') {
          next = mergeProjectedBrowseEntity(current, incoming, request.projection)
        }
        this.lastRequest.set(path, request)
      }
      if (current && fieldVersions) {
        const updates: Partial<BrowseItemPayload> = {}
        // An edit must use the revision that belongs to the projected values.
        if ((fieldVersions.version ?? 0) > request.mutationVersion) updates.version = current.version
        if ((fieldVersions.star ?? 0) > request.mutationVersion) updates.star = current.star
        if ((fieldVersions.notes ?? 0) > request.mutationVersion) updates.notes = current.notes
        if ((fieldVersions.tags ?? 0) > request.mutationVersion) updates.tags = current.tags
        if ((fieldVersions.metrics ?? 0) > request.mutationVersion) {
          Object.assign(updates, preserveCurrentMutableMetrics(next, current))
        }
        if (Object.keys(updates).length) next = { ...next, ...updates }
      }
      this.entities.set(path, next)
      changed.push(path)
    }
    this.retainUnused(changed)
    this.notify(changed)
    return changed
  }

  seed(items: Iterable<BrowseItemPayload>): string[] {
    const byPath = new Map<string, BrowseItemPayload>()
    for (const item of items) {
      if (item.path && !this.entities.has(item.path)) byPath.set(item.path, item)
    }
    const changed = Array.from(byPath.keys()).sort()
    for (const path of changed) this.entities.set(path, byPath.get(path)!)
    this.retainUnused(changed)
    this.notify(changed)
    return changed
  }

  patch(patch: BrowseEntityPatch, options: BrowseEntityPatchOptions = {}): boolean {
    const current = this.entities.get(patch.path)
    if (!current) {
      for (const edits of this.pendingPages) edits.set(patch.path, { patch, options })
      return false
    }
    const next = patchBrowseEntity(current, patch, options)
    const changedFields: MutableFieldVersions = {}
    if (next === current) return false
    if (next.version !== current.version) changedFields.version = 0
    if (next.star !== current.star) changedFields.star = 0
    if (next.notes !== current.notes) changedFields.notes = 0
    if (next.tags !== current.tags) changedFields.tags = 0
    if (next.metrics !== current.metrics) changedFields.metrics = 0
    this.mutationVersion += 1
    const versions = this.mutableFieldVersions.get(patch.path) ?? {}
    for (const field of Object.keys(changedFields) as (keyof MutableFieldVersions)[]) {
      versions[field] = this.mutationVersion
    }
    this.mutableFieldVersions.set(patch.path, versions)
    this.entities.set(patch.path, next)
    this.notify([patch.path])
    return true
  }

  subscribe(paths: readonly string[], notify?: BrowseSubscription['notify']): BrowseSubscription {
    const view = { paths: new Set(paths), notify }
    this.subscriptions.add(view)
    for (const path of paths) this.unreferencedAt.delete(path)
    return view
  }

  unsubscribe(views: Iterable<BrowseSubscription>): void {
    // An interrupted refresh can discard hundreds of pages together.
    // Detach all of them before asking which views still need each row.
    const retired = [...views].filter(view => this.subscriptions.delete(view))
    for (const view of retired) this.retainUnused(view.paths)
  }

  // Hold overlapping rows continuously when the grid takes over a page
  // or switches order. Extensions only have to pin the new edge.
  observe(notify?: BrowseSubscription['notify']) {
    let view: BrowseSubscription | undefined
    let previous: readonly string[] = []
    const release = () => {
      if (view) this.unsubscribe([view])
      view = undefined
      previous = []
    }
    const replace = (paths: readonly string[]): readonly string[] => {
      if (!paths.length) {
        release()
        return paths
      }
      const added = addedPaths(previous, paths)
      previous = paths
      if (!view || !added) {
        const former = view
        view = this.subscribe(paths, notify)
        if (former) this.unsubscribe([former])
        return paths
      }
      for (const path of added) {
        view.paths.add(path)
        this.unreferencedAt.delete(path)
      }
      return added
    }
    return { replace, release }
  }

  private retainUnused(paths: Iterable<string>): void {
    // During a refresh each incoming page holds its own reference until
    // the grid takes over. Check the newest subscription first.
    const views = [...this.subscriptions].reverse()
    const now = this.now()
    for (const path of paths) {
      if (views.some(view => view.paths.has(path)) || !this.entities.has(path)) continue
      // Map.set alone would leave a refreshed entry in its old position.
      this.unreferencedAt.delete(path)
      this.unreferencedAt.set(path, now)
    }
    this.prune(now)
  }

  evict(path: string): boolean {
    // Acquiring a reference always removes the path from the queue.
    if (!this.unreferencedAt.delete(path)) return false
    this.entities.delete(path)
    const draft = this.ratings.get(path)
    if (draft) this.ratings.set(path, { star: draft.star })
    this.lastRequest.delete(path)
    this.mutableFieldVersions.delete(path)
    return true
  }

  prune(now = this.now()): string[] {
    const removed: string[] = []
    for (const [path, since] of this.unreferencedAt) {
      if (this.unreferencedAt.size <= this.maxUnreferenced && now - since < this.unreferencedTtlMs) break
      if (this.evict(path)) removed.push(path)
    }
    return removed
  }

  size(): number {
    return this.entities.size
  }

  revision(): number {
    return this.notificationRevision
  }

  private notify(paths: readonly string[]): void {
    if (!paths.length) return
    this.notificationRevision++
    for (const view of this.subscriptions) {
      if (!view.notify) continue
      const changed = paths.filter(path => view.paths.has(path))
      if (changed.length) view.notify(changed)
    }
  }
}

function mergeProjectedBrowseEntity(
  current: BrowseItemPayload,
  incoming: BrowseItemPayload,
  projection: BrowseWindowProjection,
): BrowseItemPayload {
  const metrics = replaceProjectedKeys(current.metrics, incoming.metrics, projection.metric_keys)
  const metricLabels = replaceProjectedKeys(
    current.metric_labels ?? undefined,
    incoming.metric_labels ?? undefined,
    projection.metric_keys,
  )
  const categoricals = replaceProjectedKeys(
    current.categoricals ?? undefined,
    incoming.categoricals ?? undefined,
    projection.categorical_keys,
  )
  const mutableMetricKeys = new Set(current.mutable_metric_keys ?? [])
  for (const key of projection.metric_keys) mutableMetricKeys.delete(key)
  for (const key of incoming.mutable_metric_keys ?? []) mutableMetricKeys.add(key)
  return {
    ...current,
    ...incoming,
    metrics,
    metric_labels: metricLabels,
    categoricals,
    mutable_metric_keys: Array.from(mutableMetricKeys).sort(),
  }
}

function replaceProjectedKeys<T>(
  current: Record<string, T> | undefined,
  incoming: Record<string, T> | undefined,
  projectedKeys: readonly string[],
): Record<string, T> | undefined {
  const next = createFieldRecord(current)
  for (const key of projectedKeys) delete next[key]
  Object.assign(next, incoming ?? {})
  return Object.keys(next).length ? next : undefined
}

function preserveCurrentMutableMetrics(
  next: BrowseItemPayload,
  current: BrowseItemPayload,
): Pick<BrowseItemPayload, 'metrics' | 'mutable_metric_keys'> {
  const metrics = createFieldRecord(next.metrics)
  for (const key of next.mutable_metric_keys ?? []) delete metrics[key]
  for (const key of current.mutable_metric_keys ?? []) {
    const value = current.metrics?.[key]
    if (value != null) metrics[key] = value
  }
  return {
    metrics: Object.keys(metrics).length ? metrics : undefined,
    mutable_metric_keys: current.mutable_metric_keys,
  }
}

export const browseEntityStore = new BrowseEntityStore()
