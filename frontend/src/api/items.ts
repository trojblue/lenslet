import { useMemo, useSyncExternalStore } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { api, makeIdempotencyKey } from './client'
import { shareFieldData } from './fieldCache'
import { usePollingEnabled } from './polling'
import { browseEntityStore } from '../app/model/browseEntityStore'
import { LONG_SYNC_THRESHOLD_MS } from '../lib/constants'
import { FetchError, retryImageRead, withAbortSignal } from '../lib/fetcher'
import { imagePublication } from '../lib/workspace'
import type { AcceptedEventIdentity, BrowseItemPayload, Sidecar, SidecarMutationResponse, SidecarPatch } from '../lib/types'
import { labelPersistenceTracker, requestLabelPersistenceRefresh, type LabelPersistenceRepair } from './labelPersistence'
import {
  bindSidecarHandoff, columnKey, editedBaseline, recoveryEntry, takeSidecarRecovery, type AnnotationColumn, type RecoveryEntry,
} from './sidecarRecovery'
import { SidecarReceipts, type PeerAnnotation } from './sidecarReceipts'
import { recoveredDecision, splitChanges, splitTagChanges, tagsEqual } from './sidecarReview'

export const sidecarQueryKey = (path: string, scopeKey?: string) => (
  scopeKey ? ['item', path, scopeKey] as const : ['item', path] as const
)

export const itemDetailQueryKey = (path: string, scopeKey?: string) => (
  scopeKey ? ['item-detail', path, scopeKey] as const : ['item-detail', path] as const
)

export function setSidecarQueryDataForPath(
  queryClient: QueryClient,
  path: string,
  sidecar: Sidecar,
): void {
  const mergeSidecar = (current: Sidecar | undefined): Sidecar => ({
    ...current,
    ...sidecar,
    table_fields: sidecar.table_fields === undefined ? current?.table_fields : sidecar.table_fields,
  })
  const existing = queryClient.getQueriesData<Sidecar>({ queryKey: sidecarQueryKey(path) })
    .find((entry): entry is [readonly unknown[], Sidecar] => entry[1] !== undefined)?.[1]
  queryClient.setQueryData(sidecarQueryKey(path), mergeSidecar(existing))
  queryClient.setQueriesData<Sidecar>(
    { queryKey: sidecarQueryKey(path) },
    (current) => mergeSidecar(current),
  )
}

export function updateItemDetailQueryDataForPath(
  queryClient: QueryClient,
  path: string,
  updater: (current: BrowseItemPayload | undefined) => BrowseItemPayload | undefined,
): void {
  queryClient.setQueriesData<BrowseItemPayload>({ queryKey: itemDetailQueryKey(path) }, updater)
}

type TagChanges = { add: string[]; remove: string[] }
type UpdateFields = Partial<Pick<Sidecar, 'star' | 'notes'>> & { tags?: string[] | TagChanges }
type EditBaseline = Pick<BrowseItemPayload, 'star' | 'notes' | 'tags'> & { version?: number }

export type SyncStatus = {
  state: 'idle' | 'syncing' | 'saving' | 'error'
  message?: string
  reviewPath?: string
  reviewRevision?: number
}

export type PendingSidecarEdit = {
  fields: UpdateFields
  baseline?: EditBaseline
  conflict?: Sidecar
  contested?: UpdateFields
  failed?: boolean
  recovered?: boolean
  recoveryRead?: { epoch: string | null; version: number }
  approved?: { fields: UpdateFields; baseline: Sidecar }
}

type AnnotationSnapshot = {
  path: string
  sidecar: Sidecar
  mutationId?: string
  acceptedEvent?: AcceptedEventIdentity | null
  changedFields: string[]
}

const annotationListeners = new Set<(snapshot: AnnotationSnapshot) => void>()

export function subscribeAnnotationSnapshots(listener: (snapshot: AnnotationSnapshot) => void): () => void {
  annotationListeners.add(listener)
  return () => {
    annotationListeners.delete(listener)
  }
}

function publishAnnotationSnapshot(snapshot: AnnotationSnapshot): void {
  for (const listener of annotationListeners) listener(snapshot)
}

const edits = new Map<string, PendingSidecarEdit>()
let receipts = new SidecarReceipts()
let refreshHandoff: (() => void) | undefined
let activeColumn: AnnotationColumn | undefined
type PausedColumn = { owner: AnnotationColumn; edits: RecoveryEntry[]; receipts: SidecarReceipts; notice: SyncStatus }
const pausedColumns = new Map<string | null, PausedColumn>()
const blockedPaths = new Map<string, SyncStatus & { reviewRevision: number }>()
let editRevision = 0
const SAVE_CONCURRENCY = 6
const PATCH_TIMEOUT_MS = 15_000
const ACKNOWLEDGED_PATCH_GRACE_MS = 100
const MAX_AUTOMATIC_REBASES = 2
const waiting = new Set<() => void>()
const inflightByPath = new Map<string, Promise<boolean>>()
const inflightStartByPath = new Map<string, number>()
type ActiveMutation = {
  path: string
  column?: AnnotationColumn
  submitted?: PendingSidecarEdit
  accepted?: SidecarMutationResponse
  onAccepted?: () => void
  handoff?: RecoveryEntry | PendingSidecarEdit | 'matched'
  observed?: Sidecar
  peer?: PeerAnnotation
}
const localMutations = new Map<string, ActiveMutation>()

export function isLocalSidecarMutation(id?: string): boolean {
  return !!id && localMutations.has(id)
}

const FALLBACK_SIDECAR_INTERVAL = 12_000

const syncListeners = new Set<(status: SyncStatus) => void>()
const inflightAgeListeners = new Set<(oldestStart: number | null) => void>()
let syncState: SyncStatus = { state: 'idle' }

function notifySync(next: SyncStatus) {
  if (syncState.state !== next.state || syncState.message !== next.message
    || syncState.reviewRevision !== next.reviewRevision) syncState = next
  for (const listener of syncListeners) {
    listener(syncState)
  }
}

function pausedReview(epoch: string | null) {
  for (const column of pausedColumns.values()) {
    if (column.edits.length || column.receipts.interrupted(epoch)) return column.notice
  }
}

function updateSyncState() {
  const blocked = blockedPaths.values().next().value
  if (blocked) {
    notifySync(blocked)
    return
  }
  if (edits.size) {
    notifySync({ state: 'syncing' })
    return
  }
  const persistence = labelPersistenceTracker.snapshot()
  if (persistence.state === 'failed') {
    notifySync({ state: 'error', message: persistence.error ?? 'Label storage is unavailable' })
    return
  }
  const review = pausedReview(persistence.bootEpoch)
  if (review) {
    notifySync(review)
    return
  }
  if (persistence.state === 'saving') {
    notifySync({ state: 'saving' })
    return
  }
  notifySync({ state: 'idle' })
}

labelPersistenceTracker.subscribe(snapshot => {
  receipts.confirm(snapshot)
  for (const [id, column] of pausedColumns) {
    column.receipts.confirm(snapshot)
    if (!column.edits.length && !column.receipts.size) pausedColumns.delete(id)
  }
  updateSyncState()
})

function getOldestInflightStart(): number | null {
  let oldest: number | null = null
  for (const ts of inflightStartByPath.values()) {
    oldest = oldest == null ? ts : Math.min(oldest, ts)
  }
  return oldest
}

function notifyInflightAge(): void {
  const next = getOldestInflightStart()
  for (const listener of inflightAgeListeners) {
    listener(next)
  }
}

function recordEdit(path: string, edit: PendingSidecarEdit | null): void {
  editRevision++
  // A recovered rating still needs a decision. The gallery keeps the
  // confirmed value even if this photo moved into a different filter.
  const pending = edit?.recovered || edit?.recoveryRead ? undefined : edit?.approved?.fields ?? edit?.fields
  browseEntityStore.setPendingRating(path, pending?.star)
  if (edit) edits.set(path, edit)
  else edits.delete(path)
  const message = edit?.recovered ? 'Recovered edits' : edit?.failed ? 'Unsaved changes' : 'Conflicting edits'
  if (!edit?.conflict && !edit?.failed) blockedPaths.delete(path)
  else if (blockedPaths.get(path)?.message !== message) {
    blockedPaths.set(path, {
      state: 'error',
      message,
      reviewPath: path,
      reviewRevision: editRevision,
    })
  }
}

function setEdit(path: string, edit: PendingSidecarEdit | null): void {
  recordEdit(path, edit)
  refreshHandoff?.()
  updateSyncState()
}

export function pendingSidecarEdit(path: string): PendingSidecarEdit | null {
  return edits.get(path) ?? null
}

export function currentSidecarColumn(): Readonly<AnnotationColumn> | undefined {
  return activeColumn
}

export function pendingSidecarChanges() {
  // Once a different workspace answers, this tab cannot verify the old
  // server's last flush. Keep its unresolved values in the user's download.
  return recoverySources().flatMap(column => {
    const changes = new Map<string, UpdateFields>()
    for (const [path, { fields }] of column.receipts) {
      changes.set(path, mergeFields(changes.get(path), fields))
    }
    for (const [path, fields] of column.edits) changes.set(path, mergeFields(changes.get(path), fields))
    const source = pausedColumns.size ? { imageColumn: column.name } : {}
    return Array.from(changes, ([path, fields]) => ({ path, ...source, ...fields }))
  })
}

export function pendingSidecarStatus(matches: (path: string) => boolean): 'saving' | 'blocked' | null {
  for (const path of blockedPaths.keys()) if (matches(path)) return 'blocked'
  for (const path of edits.keys()) if (matches(path)) return 'saving'
  return null
}

export function useHasUnsavedSidecars() {
  const unsaved = () => edits.size > 0 || !!pausedReview(labelPersistenceTracker.snapshot().bootEpoch)
  return useSyncExternalStore(subscribeSyncStatus, unsaved, () => false)
}

function blockedEdits(source: ReadonlyMap<string, PendingSidecarEdit>) {
  // A late failure must never move ahead of a photo already under review.
  const blocked: [string, PendingSidecarEdit][] = []
  for (const path of blockedPaths.keys()) {
    const edit = source.get(path)
    if (edit) blocked.push([path, edit])
  }
  return blocked
}

export function useBlockedSidecarEdits() {
  // Keep ordinary save progress out of the application shell.
  const revision = useSyncExternalStore(subscribeSyncStatus, () => blockedPaths.size && editRevision, () => 0)
  return useMemo(() => ({ problems: blockedEdits(edits), revision }), [revision])
}

export function usePendingSidecarEdits(paths: readonly string[]) {
  const revision = useSyncExternalStore(subscribeSyncStatus, () => editRevision, () => 0)
  return useMemo(() => {
    const selected = new Map<string, PendingSidecarEdit>()
    if (edits.size) {
      for (const path of paths) {
        const edit = edits.get(path)
        if (edit) selected.set(path, edit)
      }
    }
    return { selected, blocked: blockedEdits(selected) }
  }, [paths, revision])
}

export function subscribeSyncStatus(listener: (status: SyncStatus) => void): () => void {
  syncListeners.add(listener)
  listener(syncState)
  return () => {
    syncListeners.delete(listener)
  }
}

// Dismissing one notice must not hide a later failure. The first
// unresolved edit remains reachable from Sync even after dismissal.
export function syncStatusSnapshot(reviewAfter = 0): SyncStatus {
  if (!reviewAfter) return syncState
  for (const issue of blockedPaths.values()) {
    if (issue.reviewRevision > reviewAfter) return issue
  }
  return syncState
}

export function useSyncStatus(reviewAfter = 0) {
  const snapshot = () => syncStatusSnapshot(reviewAfter)
  return useSyncExternalStore(subscribeSyncStatus, snapshot, snapshot)
}

function longSaveDelay(start: number | null): number {
  return start === null ? Infinity : start + LONG_SYNC_THRESHOLD_MS + 1 - Date.now()
}

export function subscribeLongRunningSidecarSave(listener: (active: boolean) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let active = false
  const check = (start: number | null) => {
    const delay = longSaveDelay(start)
    const overdue = delay <= 0
    if (start === null || overdue) {
      clearTimeout(timer)
      timer = undefined
    } else if (timer === undefined) {
      // Later saves can share the earliest wakeup. Recheck the oldest
      // remaining request then, without rendering for each completion.
      timer = setTimeout(() => {
        timer = undefined
        check(getOldestInflightStart())
      }, delay)
    }
    if (active === overdue) return
    active = overdue
    listener(active)
  }
  inflightAgeListeners.add(check)
  check(getOldestInflightStart())
  return () => {
    inflightAgeListeners.delete(check)
    clearTimeout(timer)
  }
}

export function useLongRunningSidecarSave(): boolean {
  return useSyncExternalStore(
    subscribeLongRunningSidecarSave,
    () => longSaveDelay(getOldestInflightStart()) <= 0,
    () => false,
  )
}

function buildPatch(fields: UpdateFields): SidecarPatch {
  const patch: SidecarPatch = {}
  if (Object.prototype.hasOwnProperty.call(fields, 'star')) {
    patch.set_star = fields.star ?? null
  }
  if (Object.prototype.hasOwnProperty.call(fields, 'notes')) {
    patch.set_notes = fields.notes ?? ''
  }
  if (Array.isArray(fields.tags)) {
    patch.set_tags = fields.tags
  } else if (fields.tags) {
    if (fields.tags.add.length) patch.add_tags = fields.tags.add
    if (fields.tags.remove.length) patch.remove_tags = fields.tags.remove
  }
  return patch
}

function normalizeTags(values: string[] | null | undefined): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of values ?? []) {
    if (typeof raw !== 'string') continue
    const val = raw.trim()
    if (!val || seen.has(val)) continue
    seen.add(val)
    out.push(val)
  }
  return out
}

export function applyTagChanges(current: string[], change?: UpdateFields['tags']): string[] {
  if (!change) return current
  if (Array.isArray(change)) return change
  const remove = new Set(change.remove)
  return normalizeTags([...current.filter((tag) => !remove.has(tag)), ...change.add])
}

// A single-photo edit specifies all tags. A multi-edit only changes the
// shared tags the user actually added or removed, even during a queued save.
function mergeFields(previous: UpdateFields | undefined, patch: UpdateFields): UpdateFields {
  const fields = { ...previous, ...patch }
  const change = patch.tags
  if (!previous?.tags || !change || Array.isArray(change)) return fields
  fields.tags = Array.isArray(previous.tags)
    ? applyTagChanges(previous.tags, change)
    : {
      add: applyTagChanges(previous.tags.add, change),
      remove: applyTagChanges(previous.tags.remove, { add: change.remove, remove: change.add }),
    }
  return fields
}

// A second field may have been started before or after the first save.
// Preserve what the user saw when they first edited each field. A mixture
// of revisions needs a fresh comparison before it can authorize a PATCH.
function mergeBaseline(previous: PendingSidecarEdit | undefined, patch: UpdateFields, incoming?: EditBaseline) {
  if (!previous?.baseline || !incoming) return previous?.baseline ?? incoming
  const { fields, baseline } = previous
  if (baseline.version !== undefined && baseline.version === incoming.version) return baseline
  const notes = patch.notes !== undefined && fields.notes === undefined
  const tags = patch.tags !== undefined && fields.tags === undefined
  const star = patch.star !== undefined && fields.star === undefined
  if (!notes && !tags && !star) return baseline
  return {
    notes: notes ? incoming.notes : baseline.notes,
    tags: tags ? incoming.tags : baseline.tags,
    star: star ? incoming.star : baseline.star,
  }
}

function isPatchSatisfied(patch: SidecarPatch, current: Sidecar): boolean {
  if (patch.set_star !== undefined && (current.star ?? null) !== patch.set_star) {
    return false
  }
  if (patch.set_notes !== undefined && (current.notes ?? '') !== (patch.set_notes ?? '')) {
    return false
  }
  if (patch.set_tags !== undefined) {
    const wanted = normalizeTags(patch.set_tags)
    const existing = normalizeTags(current.tags)
    return tagsEqual(wanted, existing)
  }
  const existing = normalizeTags(current.tags)
  for (const tag of normalizeTags(patch.add_tags)) {
    if (!existing.includes(tag)) return false
  }
  for (const tag of normalizeTags(patch.remove_tags)) {
    if (existing.includes(tag)) return false
  }
  return true
}

function publishAcceptedEdit(mutation: ActiveMutation, edit: PendingSidecarEdit, response: SidecarMutationResponse) {
  if (mutation.observed && mutation.observed.version > response.sidecar.version) return
  publishAnnotationSnapshot({
    path: mutation.path, sidecar: response.sidecar, mutationId: response.mutation_id,
    acceptedEvent: response.accepted_event, changedFields: Object.keys(edit.fields),
  })
}

// A live acknowledgement can arrive before the HTTP reply, even when
// that reply never reaches the tab. Match this exact submission only.
function observeAcceptance(path: string, response: SidecarMutationResponse) {
  const { accepted_event: event, sidecar } = response
  if (!event || event.boot_epoch !== response.durable_watermark.boot_epoch) return
  const local = localMutations.get(response.mutation_id)
  if (local && local.path !== path) return
  let changed = false
  if (local?.submitted && !local.accepted && isPatchSatisfied(buildPatch(local.submitted.fields), sidecar)) {
    local.accepted = response
    changed = true
    if (local.column === activeColumn) {
      receipts.accept(path, local.submitted, response, local.peer)
      // Let the viewer recognize its own removal in the same update as the gallery.
      publishAcceptedEdit(local, local.submitted, response)
    } else acknowledgePausedSave(local, response)
    local.onAccepted?.()
  }
  const peer = { event, sidecar }
  if (activeColumn !== local?.column && receipts.get(path)) {
    receipts.observePeer(path, peer)
    changed = true
  }
  for (const paused of pausedColumns.values()) {
    if (paused.owner !== local?.column && paused.receipts.get(path)) {
      paused.receipts.observePeer(path, peer)
      changed = true
    }
  }
  for (const mutation of localMutations.values()) {
    if (mutation !== local && !mutation.accepted && mutation.path === path) mutation.peer = peer
  }
  if (changed) refreshHandoff?.()
}

export function observeSidecarUpdate(
  path: string, current: Sidecar, acceptance?: Omit<SidecarMutationResponse, 'sidecar'>,
): void {
  // A plain read can reuse the revision of a write the server lost.
  if (acceptance) observeAcceptance(path, { ...acceptance, sidecar: current })
  for (const mutation of localMutations.values()) {
    if (mutation.column === activeColumn && mutation.path === path
      && (!mutation.observed || current.version > mutation.observed.version)) {
      mutation.observed = current
    }
  }
  const edit = edits.get(path)
  if (edit?.recovered || edit?.recoveryRead) {
    // A newer draft can undo an unflushed change. A peer may even reuse
    // the lost revision before we learn the new boot epoch. Keep the undo
    // until the restart check can compare both edits together.
    const epoch = labelPersistenceTracker.snapshot().bootEpoch
    if (edit.recoveryRead?.epoch === epoch && current.version <= edit.recoveryRead.version) return
    if (receipts.get(path)?.some(write => write.epoch !== epoch
      || (write.version >= current.version && !isPatchSatisfied(buildPatch(write.fields), current)))) return
    const next = recoveredDecision(edit, current, epoch)
    // A matching read removes the need for a decision. It cannot tell us
    // whether the write reached disk. Keep listening for its exact receipt.
    for (const mutation of localMutations.values()) {
      if (mutation.handoff !== edit) continue
      if (next) mutation.handoff = next
      else if (mutation.submitted
        && isPatchSatisfied(buildPatch(mutation.submitted.fields), current)) mutation.handoff = 'matched'
    }
    setEdit(path, next)
    return
  }
  if (!edit?.conflict || current.version < edit.conflict.version) return
  const changes = splitChanges(edit, current)
  if (blockConflictingEdit(path, edit, current, changes.review)) return
  // A peer resolved the conflict. Finish only the unrelated edits.
  if (Object.keys(changes.keep).length) void startFlush(path, { fields: changes.keep, baseline: current })
  else setEdit(path, null)
}

// A peer can update the cache after a read starts but before its response
// arrives. Keep that live annotation and still take file details from the GET.
async function readWithLiveEdits<T>(
  client: QueryClient,
  path: string,
  read: () => Promise<T>,
  merge: (data: T, live: Sidecar | undefined) => T,
): Promise<T> {
  const column = activeColumn
  const key = sidecarQueryKey(path)
  const initial = client.getQueryData<Sidecar>(key)
  const data = await read()
  if (column !== activeColumn) return data
  const live = client.getQueryData<Sidecar>(key)
  return merge(data, live !== initial ? live : undefined)
}

// Every Inspector read and edit must refer to the presented image column.
export function useSidecar(path: string, enabled = true, scopeKey?: string, baseline?: EditBaseline | null) {
  const pollingEnabled = usePollingEnabled()
  const client = useQueryClient()
  return useQuery({
    queryKey: sidecarQueryKey(path, scopeKey),
    structuralSharing: shareFieldData,
    queryFn: ({ signal }) => readWithLiveEdits(
      client, path, () => api.getSidecar(path, signal),
      (data, live) => {
        if (live && live.version > data.version) return { ...data, ...live, table_fields: data.table_fields }
        const edit = edits.get(path)
        if (!signal.aborted && (edit?.recovered || edit?.recoveryRead)) observeSidecarUpdate(path, data)
        if (baseline && !signal.aborted && !edits.has(path)) publishObservedSidecar(path, data, baseline, live)
        return data
      },
    ),
    enabled: !!path && enabled,
    staleTime: 30_000, // Sidecar data doesn't change often
    gcTime: 5 * 60_000,
    retry: retryImageRead(2),
    refetchInterval: enabled && pollingEnabled ? FALLBACK_SIDECAR_INTERVAL : false,
    refetchIntervalInBackground: enabled && pollingEnabled,
  })
}

export function useItemDetail(path: string, enabled = true, scopeKey?: string) {
  const client = useQueryClient()
  return useQuery({
    queryKey: itemDetailQueryKey(path, scopeKey),
    structuralSharing: shareFieldData,
    queryFn: ({ signal }) => readWithLiveEdits(
      client, path, () => api.getItemDetail(path, signal),
      (data, live) => live ? { ...data, version: live.version, notes: live.notes, tags: live.tags, star: live.star } : data,
    ),
    enabled: !!path && enabled,
    staleTime: 30_000,
    gcTime: 5 * 60_000,
    retry: retryImageRead(2),
  })
}

// A final response can release another queued write while the browser
// is closing the document. Resume if the user stays for another frame.
let nextFrame: Promise<void> | undefined
export function holdSidecarWrites() {
  nextFrame ??= new Promise(resolve => {
    requestAnimationFrame(() => {
      nextFrame = undefined
      resolve()
    })
  })
}

// Keep the exact submission, including its publication, through retries.
async function saveWithRetry(mutation: ActiveMutation, edit: PendingSidecarEdit, version: number, key: string) {
  const { column, path } = mutation
  const patch = { ...buildPatch(edit.fields), base_version: version }
  const options = {
    idempotencyKey: key, ifMatch: version, publication: imagePublication(),
    before: editedBaseline(edit.fields, edit.baseline),
  }
  mutation.submitted = edit
  // The event often beats a healthy reply by a few milliseconds. Let it
  // finish on the same connection, but release a stalled slot promptly.
  const submit = async () => {
    const transfer = new AbortController()
    const abort = () => transfer.abort()
    let deadline = setTimeout(abort, PATCH_TIMEOUT_MS)
    mutation.onAccepted = () => {
      clearTimeout(deadline)
      deadline = setTimeout(abort, ACKNOWLEDGED_PATCH_GRACE_MS)
    }
    try {
      const request = api.patchSidecar(path, patch, { ...options, signal: transfer.signal })
      return await withAbortSignal(request, transfer.signal)
    } finally {
      clearTimeout(deadline)
      mutation.onAccepted = undefined
    }
  }
  for (let attempt = 0; ; attempt++) {
    if (nextFrame && column === activeColumn) await nextFrame
    if (column !== activeColumn) throw new DOMException('The edit session ended', 'AbortError')
    if (mutation.accepted) return mutation.accepted
    try {
      return await submit()
    } catch (error) {
      if (mutation.accepted) return mutation.accepted
      if (column !== activeColumn || attempt >= 2 || (error instanceof FetchError && error.status < 500)) throw error
      await new Promise<void>(resolve => {
        const wait = setTimeout(resolve, 1000 * 2 ** attempt)
        mutation.onAccepted = () => {
          clearTimeout(wait)
          resolve()
        }
      })
    }
  }
}

function remainingFields(latest: UpdateFields, sent: UpdateFields): UpdateFields {
  const next: UpdateFields = {}
  if (latest.notes !== undefined && latest.notes !== sent.notes) next.notes = latest.notes
  if (latest.star !== undefined && latest.star !== sent.star) next.star = latest.star
  const tags = latest.tags
  const prior = sent.tags
  if (!tags || tags === prior) return next
  if (prior && !Array.isArray(tags) && !Array.isArray(prior)) {
    // Group edits accumulate. Only new or reversed operations remain.
    const add = tags.add.filter(tag => !prior.add.includes(tag))
    const remove = tags.remove.filter(tag => !prior.remove.includes(tag))
    if (add.length || remove.length) next.tags = { add, remove }
  } else if (!Array.isArray(tags) || !Array.isArray(prior) || !tagsEqual(tags, prior)) {
    next.tags = tags
  }
  return next
}

// Acknowledgement advances only the fields sent. Apply the same rule in
// the live queue, when parking a column and when leaving the page.
function afterSubmission(latest: PendingSidecarEdit, sent: PendingSidecarEdit, sidecar: Sidecar) {
  const fields = remainingFields(latest.fields, sent.fields)
  if (!Object.keys(fields).length) return
  const baseline = mergeBaseline({ fields: sent.fields, baseline: sidecar }, fields, latest.baseline)
  return { fields, baseline }
}

function blockConflictingEdit(
  path: string, edit: PendingSidecarEdit, current: Sidecar, review = splitChanges(edit, current).review,
): boolean {
  if (!edit.baseline || !Object.keys(review).length) return false
  setEdit(path, { ...edit, conflict: current, contested: { ...edit.contested, ...review } })
  return true
}

// Only compare versions observed during this save. A new workspace or
// refreshed source can reuse the same path with a lower version.
function latestSidecar(mutation: ActiveMutation, received: Sidecar) {
  const live = mutation.observed
  return live && live.version > received.version ? live : received
}

// Reads and conflicts may be the only copy of a missed peer edit. A new
// version can also arrive without a visible change to any annotation.
function publishObservedSidecar(path: string, sidecar: Sidecar, baseline?: EditBaseline, observed?: Sidecar) {
  if (observed && observed.version >= sidecar.version) return
  const changedFields: string[] = []
  if (baseline) {
    if ((baseline.notes ?? '') !== sidecar.notes) changedFields.push('notes')
    if (!tagsEqual(baseline.tags ?? [], sidecar.tags)) changedFields.push('tags')
    if ((baseline.star ?? null) !== (sidecar.star ?? null)) changedFields.push('star')
  }
  if (changedFields.length || baseline?.version !== sidecar.version) {
    publishAnnotationSnapshot({ path, sidecar, changedFields })
  }
}

async function saveNext(path: string, rebasesLeft = MAX_AUTOMATIC_REBASES): Promise<boolean> {
  const column = activeColumn
  // Keep the whole draft available for a reload, but only submit the
  // fields the user approved in this particular comparison.
  const queued = edits.get(path)
  let edit: PendingSidecarEdit | undefined = queued?.approved ?? queued
  if (!edit) return true
  let version = edit.baseline?.version
  const key = makeIdempotencyKey('patch')
  const mutation: ActiveMutation = { path, column }
  localMutations.set(key, mutation)
  try {
    if (version === undefined) {
      const current = latestSidecar(mutation, await api.getSidecar(path))
      if (column !== activeColumn) return false
      const latest = edits.get(path)
      if (!latest) return true
      publishObservedSidecar(path, current, latest.baseline, mutation.observed)
      if (isPatchSatisfied(buildPatch(latest.fields), current)) {
        setEdit(path, null)
        return true
      }
      if (blockConflictingEdit(path, latest, current)) return false
      edit = { ...latest, baseline: current }
      version = current.version
      setEdit(path, edit)
    }
    const response = await saveWithRetry(mutation, edit, version, key)
    if (column !== activeColumn) {
      if (!mutation.accepted && localMutations.has(key)) acknowledgePausedSave(mutation, response)
      return false
    }
    labelPersistenceTracker.observeMutation(path, response)
    if (column && !mutation.accepted) receipts.accept(path, edit, response, mutation.peer)
    if (!response.accepted_event && response.sidecar.version === version) {
      // The server verified our revision but did not change this photo.
      publishObservedSidecar(path, response.sidecar, edit.baseline, mutation.observed)
    } else if (!mutation.accepted) publishAcceptedEdit(mutation, edit, response)
    const latest = edits.get(path)
    const pending = latest && afterSubmission(latest, edit, response.sidecar)
    if (!pending) {
      setEdit(path, null)
      return true
    }
    const current = latestSidecar(mutation, response.sidecar)
    if (latest?.approved) {
      setEdit(path, recoveredDecision(pending, current, labelPersistenceTracker.snapshot().bootEpoch))
      return true
    }
    if (blockConflictingEdit(path, pending, current)) return false
    setEdit(path, { fields: pending.fields, baseline: current })
    return true
  } catch (error) {
    if (column !== activeColumn) return false
    const received = error instanceof FetchError && error.status === 409
      ? (error.body as { current?: Sidecar } | null)?.current
      : undefined
    const latest = edits.get(path)
    if (version === undefined || !received || !latest) throw error
    const current = latestSidecar(mutation, received)
    // An interrupted batch can leave the server at an older revision or
    // reuse our number for another edit. The field comparison still applies.
    publishObservedSidecar(path, current, latest.baseline, mutation.observed)
    if (latest.approved) {
      setEdit(path, recoveredDecision(latest, current, labelPersistenceTracker.snapshot().bootEpoch))
      return !edits.has(path)
    }
    if (isPatchSatisfied(buildPatch(latest.fields), current)) {
      setEdit(path, null)
      return true
    }
    if (blockConflictingEdit(path, latest, current)) return false
    // Unrelated changes can race more than one PATCH. Once the budget
    // runs out, offer a retry without asking the user to choose a winner.
    const next = { fields: latest.fields, baseline: current }
    if (!rebasesLeft) {
      setEdit(path, { ...next, failed: true })
      return false
    }
    setEdit(path, next)
    return saveNext(path, rebasesLeft - 1)
  } finally {
    localMutations.delete(key)
  }
}

async function flushEdits(path: string): Promise<boolean> {
  const column = activeColumn
  inflightStartByPath.set(path, Date.now())
  notifyInflightAge()
  try {
    while (column === activeColumn && edits.has(path) && !blockedPaths.has(path)) {
      if (!await saveNext(path)) return false
    }
    return true
  } catch {
    if (column !== activeColumn) return false
    const edit = edits.get(path)
    if (!edit) return true
    setEdit(path, { ...edit, failed: true })
    return false
  } finally {
    if (column === activeColumn) {
      inflightByPath.delete(path)
      inflightStartByPath.delete(path)
      notifyInflightAge()
      const next = waiting.values().next().value
      if (next) {
        waiting.delete(next)
        next()
      }
      if (!inflightByPath.size) labelPersistenceTracker.confirmPendingNoops()
    }
  }
}

function startFlush(path: string, edit: PendingSidecarEdit): Promise<boolean> {
  const column = activeColumn
  const running = inflightByPath.get(path)
  setEdit(path, edit)
  if (running) return running
  const ready = inflightByPath.size < SAVE_CONCURRENCY
    ? Promise.resolve()
    : new Promise<void>((resolve) => waiting.add(resolve))
  const flush = ready.then(() => column === activeColumn && flushEdits(path))
  inflightByPath.set(path, flush)
  return flush
}

function nextEdit(previous: PendingSidecarEdit | undefined, patch: UpdateFields, baseline?: EditBaseline) {
  return {
    fields: mergeFields(previous?.fields, patch),
    baseline: mergeBaseline(previous, patch, baseline),
  }
}

// One queue per path covers ratings, notes, tags and bulk edits. The pending
// snapshot doubles as the draft when switching away and back during a save.
export function queueSidecarUpdate(
  path: string,
  patch: UpdateFields,
  baseline?: EditBaseline,
): Promise<boolean> {
  if (!Object.keys(patch).length) return Promise.resolve(true)
  const previous = edits.get(path)
  const edit = nextEdit(previous, patch, baseline)
  if (previous?.conflict || previous?.failed) {
    setEdit(path, { ...previous, ...edit })
    return Promise.resolve(false)
  }
  if (previous?.approved) return startFlush(path, { ...edit, approved: previous.approved })
  return startFlush(path, edit)
}

export function retrySidecarEdit(path: string): Promise<boolean> {
  const edit = edits.get(path)
  if (!edit?.conflict && !edit?.failed) return Promise.resolve(false)
  if (edit.conflict && edit.recoveryRead) {
    const { review, keep } = splitSidecarConflict(edit)
    return startFlush(path, {
      fields: mergeFields(keep, review), baseline: edit.conflict,
      approved: Object.keys(keep).length ? { fields: review, baseline: edit.conflict } : undefined,
    })
  }
  return startFlush(path, { fields: edit.fields, baseline: edit.conflict ?? edit.baseline, approved: edit.approved })
}

// The user can be typing in Tags when a Notes conflict arrives. Only fields
// that changed on both sides require a choice. Keep independent edits.
export function splitSidecarConflict(edit: PendingSidecarEdit) {
  if (edit.approved) return { review: edit.approved.fields, keep: remainingFields(edit.fields, edit.approved.fields) }
  return edit.conflict ? splitChanges(edit, edit.conflict) : { review: edit.fields, keep: {} }
}

export function discardSidecarEdit(path: string): void {
  const edit = edits.get(path)
  if (!edit?.conflict && !edit?.failed) return
  const { review, keep } = splitSidecarConflict(edit)
  // Keep theirs also rules out restoring an older local value of the
  // same field if the peer update reached us only through the conflict.
  if (edit.conflict) receipts.discard(path, review)
  if (Object.keys(keep).length) {
    const remaining = { fields: keep, baseline: edit.conflict ?? edit.baseline }
    if (edit.recoveryRead || edit.approved) {
      setEdit(path, { ...remaining, recoveryRead: edit.recoveryRead, failed: true, recovered: true })
    } else void startFlush(path, remaining)
  } else {
    setEdit(path, null)
  }
}

export async function bulkUpdateSidecars(
  paths: string[],
  fields: UpdateFields,
  items: readonly (EditBaseline & { path: string })[],
): Promise<void> {
  if (!paths.length) return

  // Register the intent for every image before yielding. Otherwise an older
  // batch can overwrite a newer edit to an image still waiting for a slot.
  const byPath = new Map(items.map((item) => [item.path, item]))
  // Recovery belongs to the live queue. A batch can finish after the user
  // has already resolved individual errors or moved to another photo.
  await Promise.all(paths.map((path) => queueSidecarUpdate(path, fields, byPath.get(path))))
}

export type SidecarDraftBatch = {
  paths: string[]
  fields: UpdateFields
  items: readonly (EditBaseline & { path: string })[]
}

// There is one active editor. Read it lazily on departure, without committing
// keystrokes or serializing a large selection while the user is typing.
let readDraft: (() => SidecarDraftBatch | null) | undefined
export function registerSidecarDraft(read: () => SidecarDraftBatch | null) {
  readDraft = read
  return () => { if (readDraft === read) readDraft = undefined }
}

function* editsForRecovery(): Iterable<RecoveryEntry> {
  const sent = new Map<string, ActiveMutation>()
  for (const mutation of localMutations.values()) {
    if (mutation.accepted && mutation.column === activeColumn) sent.set(mutation.path, mutation)
  }
  function handoff(path: string, edit: PendingSidecarEdit) {
    const known = sent.get(path)
    const pending = known?.submitted && known.accepted
      ? afterSubmission(edit, known.submitted, known.accepted.sidecar) : edit
    return pending && recoveryEntry(path, pending)
  }
  const draft = readDraft?.()
  const drafted = new Set(draft?.paths)
  if (draft) {
    const items = new Map(draft.items.map(item => [item.path, item]))
    for (const path of drafted) {
      const entry = handoff(path, nextEdit(edits.get(path), draft.fields, items.get(path)))
      if (entry) yield entry
    }
  }
  for (const [path, edit] of edits) {
    if (drafted.has(path)) continue
    const entry = handoff(path, edit)
    if (entry) yield entry
  }
}

function recoverySources() {
  const current = { id: activeColumn?.id ?? null, name: activeColumn?.name ?? null }
  return [
    { ...current, edits: editsForRecovery(), receipts: receipts.unconfirmed() },
    ...Array.from(pausedColumns.values(), ({ owner, edits, receipts }) => (
      { ...owner, edits, receipts: receipts.unconfirmed() }
    )),
  ]
}

function pauseColumn(owner: AnnotationColumn, entries: RecoveryEntry[], pending: SidecarReceipts) {
  if (!entries.length && !pending.size) return
  for (const mutation of localMutations.values()) {
    if (!mutation.submitted || mutation.accepted) continue
    if (mutation.column === owner || (mutation.handoff && mutation.handoff === edits.get(mutation.path))) {
      mutation.handoff = entries.find(([path]) => path === mutation.path)
    }
  }
  const label = owner.name ? `“${owner.name}”` : 'the previous image column'
  const message = owner.id
    ? `In Settings, select ${label} to review edits.`
    : `Reopen ${owner.name ? label : 'the original gallery'} to review edits.`
  const notice: SyncStatus = { state: 'error', message, reviewRevision: ++editRevision }
  pausedColumns.set(columnKey(owner), { owner, edits: entries, receipts: pending, notice })
}

function restoredEdit([, fields, baseline]: RecoveryEntry): PendingSidecarEdit {
  return { fields, baseline, failed: true, recovered: true }
}

// A reply can arrive after the user has returned to the original column.
// Follow the exact review through switches. Discarding or replacing it
// ends the association, even if a later edit has the same path and text.
function acknowledgePausedSave(mutation: ActiveMutation, response: SidecarMutationResponse) {
  const { column, path, submitted, handoff, peer } = mutation
  if (!column || !submitted || !handoff || !activeColumn) return
  const key = columnKey(column)
  const paused = pausedColumns.get(key)
  const index = paused && Array.isArray(handoff) ? paused.edits.indexOf(handoff) : -1
  if (handoff !== 'matched' && (paused ? index < 0 : edits.get(path) !== handoff)) return
  labelPersistenceTracker.observeMutation(path, response)
  const current = key === columnKey(activeColumn)
  const pending = paused?.receipts ?? (current ? receipts : new SidecarReceipts())
  pending.accept(path, submitted, response, peer)
  if (!response.accepted_event) labelPersistenceTracker.confirmPendingNoops()
  if (handoff !== 'matched') {
    const latest = Array.isArray(handoff) ? restoredEdit(handoff) : handoff
    const next = afterSubmission(latest, submitted, response.sidecar)
    const remaining = next && recoveryEntry(path, next)
    if (!paused) return setEdit(path, remaining ? restoredEdit(remaining) : null)
    if (remaining) paused.edits[index] = remaining
    else paused.edits.splice(index, 1)
  } else if (!current && !pausedColumns.has(key)) {
    // The user left again, and the read or watermark cleared the column.
    pending.confirm(labelPersistenceTracker.snapshot())
    pauseColumn(column, [], pending)
  }
  if (paused && !paused.edits.length && !paused.receipts.size) pausedColumns.delete(key)
  refreshHandoff?.()
  updateSyncState()
}

function enterColumn(column: AnnotationColumn) {
  // A new identity even on A → B → A keeps late responses, retries and
  // queued jobs from a previous visit out of this visit's live queue.
  activeColumn = { ...column }
  const key = columnKey(column)
  const paused = pausedColumns.get(key)
  pausedColumns.delete(key)
  receipts = paused?.receipts ?? new SidecarReceipts()
  const returning = new Map<RecoveryEntry, ActiveMutation>()
  for (const mutation of localMutations.values()) {
    if (Array.isArray(mutation.handoff)) returning.set(mutation.handoff, mutation)
  }
  for (const entry of paused?.edits ?? []) {
    const edit = restoredEdit(entry)
    const mutation = returning.get(entry)
    if (mutation) mutation.handoff = edit
    recordEdit(entry[0], edit)
  }
  if (receipts.interrupted(labelPersistenceTracker.snapshot().bootEpoch)) {
    for (const [path, write] of receipts.unconfirmed()) {
      labelPersistenceTracker.restorePending(path, write.epoch, write.eventId)
    }
    queueMicrotask(requestLabelPersistenceRefresh)
  }
  editRevision++
  updateSyncState()
}

function endSubmissions() {
  activeColumn = undefined
  for (const release of waiting) release()
  waiting.clear()
}

function retireColumn() {
  readDraft = undefined
  for (const path of edits.keys()) browseEntityStore.setPendingRating(path, undefined)
  edits.clear()
  blockedPaths.clear()
  inflightByPath.clear()
  inflightStartByPath.clear()
  endSubmissions()
  notifyInflightAge()
}

// Park the previous column before the editor loses focus. An image column
// may reuse the same path for different pixels, including after a reload.
export function switchSidecarColumn(column: AnnotationColumn): boolean {
  if (!activeColumn || columnKey(column) === columnKey(activeColumn)) return false
  pauseColumn(activeColumn, Array.from(editsForRecovery()), receipts)
  retireColumn()
  enterColumn(column)
  refreshHandoff?.()
  return !!syncState.reviewRevision
}

export function bindSidecarRecovery(
  workspaceId: string, column: AnnotationColumn, writable: boolean, signal: AbortSignal,
) {
  const recovered = takeSidecarRecovery(writable ? workspaceId : null)
  if (!writable) return
  for (const saved of recovered) {
    const pending = new SidecarReceipts()
    for (const [path, write] of saved.receipts) {
      labelPersistenceTracker.restorePending(path, write.epoch, write.eventId)
      pending.remember(path, write)
    }
    pauseColumn({ id: saved.id, name: saved.name }, saved.edits, pending)
  }
  enterColumn(column)
  refreshHandoff = bindSidecarHandoff(workspaceId, () => (
    edits.size || readDraft || receipts.size || pausedColumns.size ? recoverySources() : null
  ), signal)
  // Firefox can blur the editor after pagehide. Once recovery owns the
  // draft, neither that blur nor an old queue slot may submit it again.
  window.addEventListener('pagehide', event => {
    if (!event.persisted) endSubmissions()
  }, { signal })
  signal.addEventListener('abort', () => {
    refreshHandoff = undefined
    retireColumn()
    localMutations.clear()
    receipts = new SidecarReceipts()
    pausedColumns.clear()
    updateSyncState()
  }, { once: true })
}

function missingAcceptedEdit(path: string, epoch: string, current: Sidecar): PendingSidecarEdit | null {
  let missing: UpdateFields = {}
  const baseline: EditBaseline = {}
  for (const write of receipts.get(path) ?? []) {
    if (write.epoch === epoch) continue
    // A peer may already have advanced this revision after the restart.
    // Don't revive a superseded value or miss an unrelated lost field.
    const projected = missing.tags ? { ...current, tags: applyTagChanges(current.tags, missing.tags) } : current
    const before = current.version < write.version ? projected : write.before
    const { keep } = splitChanges({ fields: write.fields, baseline: before }, projected)
    if (keep.notes !== undefined) baseline.notes = write.before.notes
    if (keep.star !== undefined) baseline.star = write.before.star
    if (keep.tags && !Array.isArray(missing.tags)) {
      baseline.tags = [...(baseline.tags ?? []), ...(write.before.tags ?? [])]
    }
    missing = mergeFields(missing, keep)
  }
  return Object.keys(missing).length ? { fields: missing, baseline } : null
}

function combineInterruptedEdits(first: PendingSidecarEdit, next: PendingSidecarEdit, current: Sidecar) {
  const edit = nextEdit(first, next.fields, next.baseline)
  const earlier = first.fields.tags
  if (!earlier || Array.isArray(earlier) || !next.fields.tags) return edit

  // A group operation retains only the original values of the tags it
  // changed. The later draft owns the baseline for all other tags.
  let tags = next.baseline?.tags ?? []
  if (Array.isArray(next.fields.tags)) {
    const projected = applyTagChanges(current.tags, earlier)
    const review = first.baseline && splitTagChanges(earlier, first.baseline.tags ?? [], current.tags).review
    if (tagsEqual(tags, projected) && !review?.add.length && !review?.remove.length) tags = current.tags
  } else {
    const touched = new Set([...earlier.add, ...earlier.remove])
    tags = [...(first.baseline?.tags ?? []).filter(tag => touched.has(tag)), ...tags.filter(tag => !touched.has(tag))]
  }
  return { ...edit, baseline: { ...edit.baseline, tags } }
}

// A restart can leave an accepted write behind. Re-read the affected photo
// before offering an explicit choice. Never replay the write automatically.
async function checkInterruptedSave(path: string, epoch: string, refreshed?: Sidecar): Promise<void> {
  if (labelPersistenceTracker.snapshot().bootEpoch !== epoch) return
  const column = activeColumn
  if (!receipts.get(path)?.some(write => write.epoch !== epoch)) {
    receipts.settle(path, epoch)
    return
  }
  // A fresh edit to another field on this image may be in flight. Keep the
  // old proposal out of that PATCH and compare against its result instead.
  const active = inflightByPath.get(path)
  if (active) {
    await active
    if (column !== activeColumn) return
    return checkInterruptedSave(path, epoch)
  }
  const current = refreshed ?? await api.getSidecar(path)
  if (column !== activeColumn || labelPersistenceTracker.snapshot().bootEpoch !== epoch) return
  if (inflightByPath.has(path)) return checkInterruptedSave(path, epoch)
  const pending = edits.get(path)
  const missing = missingAcceptedEdit(path, epoch, current)
  receipts.settle(path, epoch)
  if (!missing) {
    if (pending?.recovered || pending?.recoveryRead) observeSidecarUpdate(path, current)
    return
  }
  const edit = pending ? combineInterruptedEdits(missing, pending, current) : missing
  if (isPatchSatisfied(buildPatch(edit.fields), current)) {
    if (pending) setEdit(path, null)
    return
  }
  setEdit(path, recoveredDecision(edit, current, epoch))
}

export async function reviewInterruptedSaves(client: QueryClient, repairs: LabelPersistenceRepair[], epoch: string) {
  const column = activeColumn
  if (!column || !receipts.size) return
  const paths = repairs.filter(({ path }) => receipts.get(path))
  // Reuse the active reads the repair just refreshed. A photo outside the
  // current filter still needs an authoritative check of its own.
  const refreshed = new Map(client.getQueriesData<Sidecar>({ queryKey: ['item'], type: 'active', stale: false })
    .map(([key, data]) => [key[1], data]))
  const worker = async () => {
    for (let repair = paths.pop(); repair; repair = paths.pop()) {
      if (column !== activeColumn) return
      await checkInterruptedSave(repair.path, epoch, refreshed.get(repair.path))
    }
  }
  await Promise.all(Array.from({ length: Math.min(SAVE_CONCURRENCY, paths.length) }, worker))
}
