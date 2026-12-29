import type { Query, QueryClient, QueryFunctionContext, QueryKey } from '@tanstack/react-query'
import type {
  CompareOrderMode,
  BrowseFolderPayload,
  BrowseItemPayload,
  BrowseSearchResultsPayload,
  QueryDependencyManifest,
  ViewMode,
} from '../../lib/types'
import { patchBrowseEntity, type BrowseEntityPatch, type BrowseEntityPatchOptions } from './browseEntityStore'
import { projectRatingRemoval } from './ratingRemoval'

type QueryLike = {
  queryHash?: string
  queryKey: QueryKey
  state?: {
    data?: unknown
  }
}

export type ItemCacheUpdatePayload = BrowseEntityPatch
export type ItemCacheUpdateOptions = BrowseEntityPatchOptions

export type AnnotationProjection = {
  mutationId: string
  changedFields: readonly string[]
  item: ItemCacheUpdatePayload
  replaceMutableMetrics?: boolean
}

export type ViewerQuality = 'preview' | 'original'

export type PersistedAppShellSettings = {
  viewMode: ViewMode
  gridItemSize: number
  leftOpen?: boolean
  rightOpen?: boolean
  autoloadImageMetadata: boolean
  compareOrderMode: CompareOrderMode
  compactCaptions: boolean
  showMagnifier: boolean
  viewerQuality?: ViewerQuality
  preloadThumbnails: boolean
  proxyHttpOriginals: boolean
}

export type DeferredWriteScheduler<T> = {
  schedule: (snapshot: T) => void
  flush: () => void
  cancel: () => void
}

type TimeoutHandle = ReturnType<typeof globalThis.setTimeout>
type IdleCommitHandle = number | TimeoutHandle

function isIndexedQueryKey(queryKey: QueryKey): boolean {
  return Array.isArray(queryKey)
    && (queryKey[0] === 'folder' || queryKey[0] === 'search')
}

function queryId(query: QueryLike): string {
  return query.queryHash ?? JSON.stringify(query.queryKey)
}

function patchItemCollection<T extends { items: BrowseItemPayload[] }>(
  oldData: T | undefined,
  payload: ItemCacheUpdatePayload,
  options: ItemCacheUpdateOptions,
): T | undefined {
  if (!oldData) return oldData

  let changed = false
  const items = oldData.items.map((item) => {
    if (item.path !== payload.path) return item
    const next = patchBrowseEntity(item, payload, options)
    if (next !== item) changed = true
    return next
  })

  return changed ? { ...oldData, items } : oldData
}

export class ItemQueryPathIndex {
  private readonly hashesByPath = new Map<string, Set<string>>()
  private readonly entries = new Map<string, { key: QueryKey; items: unknown[]; paths: Set<string> }>()

  subscribe(client: QueryClient): () => void {
    const cache = client.getQueryCache()
    this.seed(cache.getAll())
    return cache.subscribe(({ type, query }) => {
      if (type === 'removed') this.removeQuery(query)
      if (type === 'added' || type === 'updated') this.syncQuery(query)
    })
  }

  seed(queries: readonly QueryLike[]): void {
    this.hashesByPath.clear()
    this.entries.clear()
    for (const query of queries) {
      this.syncQuery(query)
    }
  }

  syncQuery(query: QueryLike): void {
    if (!isIndexedQueryKey(query.queryKey)) return
    const hash = queryId(query)
    const items = (query.state?.data as { items?: unknown } | undefined)?.items
    if (!Array.isArray(items) || !items.length) {
      this.deleteHash(hash)
      return
    }

    // Fetch and observer state can change many times while React Query
    // retains the same result. Only a new items array can change membership.
    const previous = this.entries.get(hash)
    if (previous?.items === items) return
    const paths = new Set<string>()
    for (const item of items) {
      const path = item?.path
      if (typeof path !== 'string' || !path) continue
      paths.add(path)
      if (previous?.paths.has(path)) continue
      const hashes = this.hashesByPath.get(path)
      if (hashes) hashes.add(hash)
      else this.hashesByPath.set(path, new Set([hash]))
    }
    this.deleteHash(hash, paths)
    this.entries.set(hash, { key: query.queryKey, items, paths })
  }

  removeQuery(query: QueryLike): void {
    this.deleteHash(queryId(query))
  }

  getQueryKeys(path: string): QueryKey[] {
    const hashes = this.hashesByPath.get(path)
    if (!hashes || !hashes.size) {
      return []
    }
    const keys: QueryKey[] = []
    for (const hash of hashes) {
      const key = this.entries.get(hash)?.key
      if (key) {
        keys.push(key)
      }
    }
    return keys
  }

  private deleteHash(hash: string, keep?: Set<string>): void {
    const previous = this.entries.get(hash)
    if (!previous) return
    for (const path of previous.paths) {
      if (keep?.has(path)) continue
      const hashes = this.hashesByPath.get(path)
      if (!hashes) continue
      hashes.delete(hash)
      if (!hashes.size) this.hashesByPath.delete(path)
    }
    this.entries.delete(hash)
  }
}

export function patchIndexedItemQueries(
  queryClient: QueryClient,
  index: ItemQueryPathIndex,
  payload: ItemCacheUpdatePayload,
  options: ItemCacheUpdateOptions = {},
): void {
  // Folder and search responses contain full items. Infinite browse pages
  // store paths only and read live annotations from the entity store.
  for (const queryKey of index.getQueryKeys(payload.path)) {
    if (!queryClient.getQueryState(queryKey)) continue
    queryClient.setQueryData<BrowseFolderPayload | BrowseSearchResultsPayload>(
      queryKey,
      (oldData) => patchItemCollection(oldData, payload, options),
    )
  }
}

function dependencyManifestFromData(data: unknown): QueryDependencyManifest | null {
  if (!data || typeof data !== 'object') return null
  const direct = (data as { dependency_manifest?: QueryDependencyManifest }).dependency_manifest
  if (direct) return direct
  const pages = (data as { pages?: unknown }).pages
  if (!Array.isArray(pages)) return null
  for (const page of pages) {
    const manifest = (page as { dependency_manifest?: QueryDependencyManifest } | null)?.dependency_manifest
    if (manifest) return manifest
  }
  return null
}

export function mutationAffectsDependencyManifest(
  changedFields: readonly string[],
  manifest: QueryDependencyManifest | null | undefined,
): boolean {
  if (!changedFields.length) return false
  if (!manifest || manifest.unknown) return true
  const fields = new Set(manifest.fields)
  const metricKeys = new Set(manifest.metric_keys)
  const categoricalKeys = new Set(manifest.categorical_keys)
  for (const changed of changedFields) {
    if (fields.has(changed)) return true
    if (changed === 'metrics' && metricKeys.size > 0) return true
    if (changed === 'categoricals' && categoricalKeys.size > 0) return true
    if (changed.startsWith('metric:') && metricKeys.has(changed.slice('metric:'.length))) {
      return true
    }
    if (
      changed.startsWith('categorical:')
      && categoricalKeys.has(changed.slice('categorical:'.length))
    ) {
      return true
    }
  }
  return false
}

const ANNOTATION_MUTATION_ID_LIMIT = 512
const ANNOTATION_MUTATION_ID_TTL_MS = 10 * 60_000

// Project each edit immediately. Once a read is obsolete, let the next
// request cover a burst of edits without starving a busy shared gallery.
const ANNOTATION_QUIET_MS = 50
const MAX_ANNOTATION_WAIT_MS = 500
const supersededReads = new WeakMap<Promise<unknown>, number>()
type Reconciliation = { queries: Query[], projected?: Query }

async function waitForAnnotationBurst(read: Promise<unknown>, signal: AbortSignal): Promise<void> {
  const deadline = performance.now() + MAX_ANNOTATION_WAIT_MS
  while (!signal.aborted) {
    const latest = supersededReads.get(read)
    if (latest === undefined) return
    const remaining = Math.min(deadline, latest + ANNOTATION_QUIET_MS) - performance.now()
    if (remaining <= 0) return
    await new Promise(resolve => setTimeout(resolve, Math.ceil(remaining)))
  }
}

export async function guardBrowseRead<T>(
  { client, queryKey, signal }: Pick<QueryFunctionContext, 'client' | 'queryKey' | 'signal'>,
  response: Promise<T>,
): Promise<T> {
  try {
    return await response
  } finally {
    if (!signal.aborted) {
      const query = client.getQueryCache().find({ queryKey, exact: true })
      if (query?.promise && supersededReads.has(query.promise)) {
        const read = query.promise
        await waitForAnnotationBurst(read, signal)
        // A newer read with the same key may already include the edit.
        if (!signal.aborted && query.promise === read) void query.cancel({ revert: true })
      }
    }
    signal.throwIfAborted()
  }
}

export class AnnotationReconciler {
  private readonly seenMutationIds = new Map<string, number>()
  private readonly pendingChangedFields = new Set<string>()
  private forceReconciliation = false
  private throwOnReconciliationError = false
  private active: Promise<void> | null = null
  private reconciliationPasses = 0

  constructor(
    private readonly queryClient: QueryClient,
    private readonly project: (
      payload: ItemCacheUpdatePayload,
      options: ItemCacheUpdateOptions,
    ) => void,
    private readonly now: () => number = () => globalThis.performance?.now() ?? Date.now(),
  ) {}

  accept(projection: AnnotationProjection): boolean {
    const now = this.now()
    this.pruneSeen(now)
    if (this.seenMutationIds.has(projection.mutationId)) return false
    this.seenMutationIds.set(projection.mutationId, now)
    this.pruneSeen(now)

    this.project(projection.item, {
      replaceMutableMetrics: projection.replaceMutableMetrics,
    })
    const first = this.invalidateAffected(projection.changedFields, false, this.active ? undefined : projection.item)
    if (!first.queries.length) return true
    if (this.active) {
      for (const query of first.queries) {
        if (query.state.fetchStatus === 'fetching' && query.promise) supersededReads.set(query.promise, performance.now())
      }
    }
    for (const field of projection.changedFields) {
      this.pendingChangedFields.add(field)
    }
    this.startReconciliation(first)
    return true
  }

  diagnostics(): { seenMutationIds: number; active: boolean; reconciliationPasses: number } {
    this.pruneSeen(this.now())
    return {
      seenMutationIds: this.seenMutationIds.size,
      active: this.active !== null,
      reconciliationPasses: this.reconciliationPasses,
    }
  }

  async whenIdle(): Promise<void> {
    while (this.active) {
      await this.active
    }
  }

  async reconcileAll(): Promise<void> {
    this.forceReconciliation = true
    this.throwOnReconciliationError = true
    this.startReconciliation()
    await this.whenIdle()
  }

  private pruneSeen(now: number): void {
    for (const [mutationId, seenAt] of this.seenMutationIds) {
      if (now - seenAt <= ANNOTATION_MUTATION_ID_TTL_MS) break
      this.seenMutationIds.delete(mutationId)
    }
    while (this.seenMutationIds.size > ANNOTATION_MUTATION_ID_LIMIT) {
      const oldest = this.seenMutationIds.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.seenMutationIds.delete(oldest)
    }
  }

  // A recently closed chart or inactive filter still has a cached result.
  // Expire all affected reads now, but only request visible ones. Disabled
  // observers can own in-flight requests too, e.g. a closed Filters menu.
  private invalidateAffected(changedFields: readonly string[], force = false, edit?: BrowseEntityPatch) {
    const ratingOnly = changedFields.length === 1 && changedFields[0] === 'star'
    const affected = this.queryClient.getQueryCache().getAll().filter((query) => {
      if (!isReconciliationQueryKey(query.queryKey)) return false
      if (force) return true
      const manifest = dependencyManifestFromData(query.state.data)
      if (!manifest && ratingOnly && query.meta?.dependsOnRatings === false) return false
      return mutationAffectsDependencyManifest(changedFields, manifest)
    })
    const projected = ratingOnly && edit ? projectRatingRemoval(affected, edit) : undefined
    for (const query of affected) {
      if (projected && query.isActive()) continue
      if (!query.isActive() && query.state.fetchStatus !== 'idle') void query.cancel({ revert: true })
      query.invalidate()
    }
    return { queries: projected ? [projected] : affected.filter(query => query.isActive()), projected }
  }

  private startReconciliation(first?: Reconciliation): void {
    if (this.active) return
    const run = async () => {
      await this.runPass(first)
      if (this.pendingChangedFields.size > 0 || this.forceReconciliation) {
        await this.runPass()
      }
    }
    this.active = run().finally(() => {
      this.active = null
      if (this.pendingChangedFields.size > 0 || this.forceReconciliation) {
        this.startReconciliation()
      }
    })
  }

  private async runPass(first?: Reconciliation): Promise<void> {
    const changedFields = Array.from(this.pendingChangedFields)
    this.pendingChangedFields.clear()
    const force = this.forceReconciliation
    this.forceReconciliation = false
    const throwOnError = this.throwOnReconciliationError
    this.throwOnReconciliationError = false
    const { queries, projected } = first ?? this.invalidateAffected(changedFields, force)
    if (!queries.length) return
    this.reconciliationPasses += 1
    await Promise.all(queries.map(async (query) => {
      const target = { queryKey: query.queryKey, exact: true }
      if (query === projected) {
        return this.queryClient.refetchQueries({ ...target, type: 'active' }, { throwOnError })
      }
      // Invalidation joins a first read without cached data. Its order or
      // counts can predate the edit even if the response arrives afterward.
      if (query.state.data === undefined && query.state.fetchStatus === 'fetching') {
        await this.queryClient.cancelQueries(target)
      }
      await this.queryClient.invalidateQueries({ ...target, refetchType: 'active' }, { throwOnError })
    }))
  }
}

function isReconciliationQueryKey(queryKey: QueryKey): boolean {
  return Array.isArray(queryKey)
    && (queryKey[0] === 'folder-query' || queryKey[0] === 'folder-facets')
}

function scheduleIdleCommit(callback: () => void): IdleCommitHandle {
  const requestIdle = (globalThis as {
    requestIdleCallback?: (cb: () => void) => number
  }).requestIdleCallback
  if (typeof requestIdle === 'function') {
    return requestIdle(callback)
  }
  return globalThis.setTimeout(callback, 0)
}

function cancelIdleCommit(handle: IdleCommitHandle): void {
  const cancelIdle = (globalThis as {
    cancelIdleCallback?: (id: number) => void
  }).cancelIdleCallback
  if (typeof cancelIdle === 'function' && typeof handle === 'number') {
    cancelIdle(handle)
    return
  }
  globalThis.clearTimeout(handle as TimeoutHandle)
}

export function createDeferredWriteScheduler<T>(
  write: (snapshot: T) => void,
  delayMs = 200,
): DeferredWriteScheduler<T> {
  let timeoutId: TimeoutHandle | null = null
  let idleId: IdleCommitHandle | null = null
  let pending: T | null = null

  const clearScheduled = () => {
    if (timeoutId != null) {
      globalThis.clearTimeout(timeoutId)
      timeoutId = null
    }
    if (idleId != null) {
      cancelIdleCommit(idleId)
      idleId = null
    }
  }

  const commit = () => {
    if (pending == null) return
    const snapshot = pending
    pending = null
    write(snapshot)
  }

  return {
    schedule(snapshot) {
      pending = snapshot
      clearScheduled()
      timeoutId = globalThis.setTimeout(() => {
        timeoutId = null
        idleId = scheduleIdleCommit(() => {
          idleId = null
          commit()
        })
      }, delayMs)
    },
    flush() {
      clearScheduled()
      commit()
    },
    cancel() {
      clearScheduled()
      pending = null
    },
  }
}
