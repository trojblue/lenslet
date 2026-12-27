import { useMemo, useSyncExternalStore } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { api, makeIdempotencyKey } from './client'
import { shareFieldData } from './fieldCache'
import { usePollingEnabled } from './polling'
import { browseEntityStore } from '../app/model/browseEntityStore'
import { LONG_SYNC_THRESHOLD_MS } from '../lib/constants'
import { FetchError, retryImageRead } from '../lib/fetcher'
import type { AcceptedEventIdentity, BrowseItemPayload, Sidecar, SidecarPatch } from '../lib/types'
import { labelPersistenceTracker } from './labelPersistence'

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
  failed?: boolean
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
const blockedPaths = new Map<string, SyncStatus & { reviewRevision: number }>()
let editRevision = 0
const SAVE_CONCURRENCY = 6
const MAX_AUTOMATIC_REBASES = 2
const waiting = new Set<() => void>()
const inflightByPath = new Map<string, Promise<boolean>>()
const inflightStartByPath = new Map<string, number>()
type ActiveMutation = { path: string; observed?: Sidecar }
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
  if (persistence.state === 'saving') {
    notifySync({ state: 'saving' })
    return
  }
  notifySync({ state: 'idle' })
}

labelPersistenceTracker.subscribe(() => updateSyncState())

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

function setEdit(path: string, edit: PendingSidecarEdit | null): void {
  editRevision++
  browseEntityStore.setPendingRating(path, edit?.fields.star)
  if (edit) edits.set(path, edit)
  else edits.delete(path)
  if (!edit?.conflict && !edit?.failed) blockedPaths.delete(path)
  else if (!blockedPaths.has(path)) {
    blockedPaths.set(path, {
      state: 'error',
      message: edit.failed ? 'Unsaved changes' : 'Conflicting edits',
      reviewPath: path,
      reviewRevision: editRevision,
    })
  }
  updateSyncState()
}

export function pendingSidecarEdit(path: string): PendingSidecarEdit | null {
  return edits.get(path) ?? null
}

export function pendingSidecarChanges() {
  return Array.from(edits, ([path, edit]) => ({ path, ...edit.fields }))
}

export function pendingSidecarStatus(matches: (path: string) => boolean): 'saving' | 'blocked' | null {
  for (const path of blockedPaths.keys()) if (matches(path)) return 'blocked'
  for (const path of edits.keys()) if (matches(path)) return 'saving'
  return null
}

export function useHasUnsavedSidecars() {
  return useSyncExternalStore(subscribeSyncStatus, () => edits.size > 0, () => false)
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
    // Keep the order in which edits became blocked so that a slower
    // response never swaps out the photo under review.
    const blocked: [string, PendingSidecarEdit][] = []
    for (const path of blockedPaths.keys()) {
      const edit = selected.get(path)
      if (edit) blocked.push([path, edit])
    }
    return { selected, blocked }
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

function tagsEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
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

export function observeSidecarUpdate(path: string, current: Sidecar): void {
  for (const mutation of localMutations.values()) {
    if (mutation.path === path && (!mutation.observed || current.version > mutation.observed.version)) {
      mutation.observed = current
    }
  }
  const edit = edits.get(path)
  if (!edit?.conflict || current.version < edit.conflict.version) return
  const { review, keep } = splitSidecarConflict(edit)
  if (!isPatchSatisfied(buildPatch(review), current) || changedWhileEditing({ ...edit, fields: keep }, current)) {
    setEdit(path, { ...edit, conflict: current })
  } else if (isPatchSatisfied(buildPatch(keep), current)) {
    setEdit(path, null)
  } else {
    // A peer resolved the conflict. Finish the unrelated edits the user made.
    void startFlush(path, { fields: keep, baseline: current })
  }
}

// A peer can update the cache after a read starts but before its response
// arrives. Keep that live annotation and still take file details from the GET.
async function readWithLiveEdits<T>(
  client: QueryClient,
  path: string,
  read: () => Promise<T>,
  merge: (data: T, live: Sidecar | undefined) => T,
): Promise<T> {
  const key = sidecarQueryKey(path)
  const initial = client.getQueryData<Sidecar>(key)
  const data = await read()
  const live = client.getQueryData<Sidecar>(key)
  return merge(data, live !== initial ? live : undefined)
}

// Inspector table fields belong to the image column. Annotation conflict
// resolution elsewhere still reads the shared workspace version.
export function useSidecar(path: string, enabled = true, scopeKey?: string, baseline?: EditBaseline | null) {
  const pollingEnabled = usePollingEnabled()
  const client = useQueryClient()
  return useQuery({
    queryKey: sidecarQueryKey(path, scopeKey),
    structuralSharing: shareFieldData,
    queryFn: ({ signal }) => readWithLiveEdits(
      client, path, () => api.getSidecar(path, { scope: 'image-column', signal }),
      (data, live) => {
        if (live && live.version > data.version) return { ...data, ...live, table_fields: data.table_fields }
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

// Keep the same idempotency key and base version across transient failures.
async function saveWithRetry(path: string, patch: SidecarPatch, version: number, key: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await api.patchSidecar(path, { ...patch, base_version: version }, {
        idempotencyKey: key,
        ifMatch: version,
      })
    } catch (error) {
      if (attempt >= 2 || (error instanceof FetchError && error.status < 500)) throw error
      await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt))
    }
  }
}

function remainingFields(latest: UpdateFields, sent: UpdateFields): UpdateFields {
  const next: UpdateFields = {}
  if (latest.notes !== sent.notes) next.notes = latest.notes
  if (latest.star !== sent.star) next.star = latest.star
  if (latest.tags && latest.tags !== sent.tags && !(
    Array.isArray(latest.tags) && Array.isArray(sent.tags) && tagsEqual(latest.tags, sent.tags)
  )) next.tags = latest.tags
  return next
}

// A group tag edit can touch many photos with different private tags. A
// peer removing a tag on one photo only contests adding that particular tag.
function splitTagChanges(changes: TagChanges, before: string[], current: string[]) {
  const keep: TagChanges = { add: [], remove: [] }
  const review: TagChanges = { add: [], remove: [] }
  for (const action of ['add', 'remove'] as const) {
    for (const tag of changes[action]) {
      const present = current.includes(tag)
      if (present === (action === 'add')) continue
      const target = present === before.includes(tag) ? keep : review
      target[action].push(tag)
    }
  }
  return { keep, review }
}

// Compare against the annotations the user saw, even when a browse row
// needed a later GET for its version. Only competing edits need a choice.
function splitChanges({ fields, baseline }: PendingSidecarEdit, current: Sidecar) {
  const keep: UpdateFields = {}
  const review: UpdateFields = {}
  if (!baseline) return { keep, review: fields }
  if (fields.notes !== undefined && fields.notes !== current.notes) {
    const target = (baseline.notes ?? '') === current.notes ? keep : review
    target.notes = fields.notes
  }
  if (fields.star !== undefined && fields.star !== (current.star ?? null)) {
    const target = (baseline.star ?? null) === (current.star ?? null) ? keep : review
    target.star = fields.star
  }
  if (Array.isArray(fields.tags)) {
    if (!tagsEqual(fields.tags, current.tags)) {
      const target = tagsEqual(baseline.tags ?? [], current.tags) ? keep : review
      target.tags = fields.tags
    }
  } else if (fields.tags) {
    const tags = splitTagChanges(fields.tags, baseline.tags ?? [], current.tags)
    if (tags.keep.add.length || tags.keep.remove.length) keep.tags = tags.keep
    if (tags.review.add.length || tags.review.remove.length) review.tags = tags.review
  }
  return { keep, review }
}

function changedWhileEditing(edit: PendingSidecarEdit, current: Sidecar): boolean {
  return !!edit.baseline && Object.keys(splitChanges(edit, current).review).length > 0
}

function blockConflictingEdit(path: string, edit: PendingSidecarEdit, current: Sidecar): boolean {
  if (!changedWhileEditing(edit, current)) return false
  setEdit(path, { ...edit, conflict: current })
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
  let edit = edits.get(path)
  if (!edit) return true
  let version = edit.baseline?.version
  const key = makeIdempotencyKey('patch')
  const mutation: ActiveMutation = { path }
  localMutations.set(key, mutation)
  try {
    if (version === undefined) {
      const current = latestSidecar(mutation, await api.getSidecar(path))
      const latest = edits.get(path)
      if (!latest) return true
      publishObservedSidecar(path, current, latest.baseline, mutation.observed)
      if (blockConflictingEdit(path, latest, current)) return false
      edit = { ...latest, baseline: current }
      version = current.version
      setEdit(path, edit)
    }
    const response = await saveWithRetry(path, buildPatch(edit.fields), version, key)
    labelPersistenceTracker.observeMutation(path, response)
    if (!response.accepted_event && response.sidecar.version === version) {
      // The server verified our revision but did not change this photo.
      publishObservedSidecar(path, response.sidecar, edit.baseline, mutation.observed)
    } else if (!mutation.observed || response.sidecar.version >= mutation.observed.version) {
      publishAnnotationSnapshot({
        path, sidecar: response.sidecar, mutationId: response.mutation_id,
        acceptedEvent: response.accepted_event, changedFields: Object.keys(edit.fields),
      })
    }
    const latest = edits.get(path)
    const pending = latest ? remainingFields(latest.fields, edit.fields) : {}
    if (!Object.keys(pending).length) {
      setEdit(path, null)
      return true
    }
    // Our acknowledgement advances only the fields we sent. Check any
    // newly queued fields against the latest peer update before saving.
    const accepted = { fields: edit.fields, baseline: response.sidecar }
    const baseline = mergeBaseline(accepted, pending, latest?.baseline)
    const current = latestSidecar(mutation, response.sidecar)
    if (blockConflictingEdit(path, { fields: pending, baseline }, current)) return false
    setEdit(path, { fields: pending, baseline: current })
    return true
  } catch (error) {
    const received = error instanceof FetchError && error.status === 409
      ? (error.body as { current?: Sidecar } | null)?.current
      : undefined
    const latest = edits.get(path)
    if (version === undefined || !received || !latest) throw error
    const current = latestSidecar(mutation, received)
    if (current.version <= version) throw error
    publishObservedSidecar(path, current, latest.baseline, mutation.observed)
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
  inflightStartByPath.set(path, Date.now())
  notifyInflightAge()
  try {
    while (edits.has(path)) {
      if (!await saveNext(path)) return false
    }
    return true
  } catch {
    const edit = edits.get(path)
    if (!edit) return true
    setEdit(path, { ...edit, failed: true })
    return false
  } finally {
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

function startFlush(path: string, edit: PendingSidecarEdit): Promise<boolean> {
  const running = inflightByPath.get(path)
  setEdit(path, edit)
  if (running) return running
  const ready = inflightByPath.size < SAVE_CONCURRENCY
    ? Promise.resolve()
    : new Promise<void>((resolve) => waiting.add(resolve))
  const flush = ready.then(() => flushEdits(path))
  inflightByPath.set(path, flush)
  return flush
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
  const edit = {
    fields: mergeFields(previous?.fields, patch),
    baseline: mergeBaseline(previous, patch, baseline),
  }
  if (previous?.conflict || previous?.failed) {
    setEdit(path, { ...previous, ...edit })
    return Promise.resolve(false)
  }
  return startFlush(path, edit)
}

export function retrySidecarEdit(path: string): Promise<boolean> {
  const edit = edits.get(path)
  if (!edit?.conflict && !edit?.failed) return Promise.resolve(false)
  return startFlush(path, { fields: edit.fields, baseline: edit.conflict ?? edit.baseline })
}

// The user can be typing in Tags when a Notes conflict arrives. Only fields
// that changed on both sides require a choice. Keep independent edits.
export function splitSidecarConflict(edit: PendingSidecarEdit) {
  if (edit.conflict) {
    const changes = splitChanges(edit, edit.conflict)
    if (Object.keys(changes.review).length) return changes
  }
  return { review: edit.fields, keep: {} }
}

export function discardSidecarEdit(path: string): void {
  const edit = edits.get(path)
  if (!edit?.conflict && !edit?.failed) return
  const { keep } = splitSidecarConflict(edit)
  if (edit.conflict && Object.keys(keep).length) {
    void startFlush(path, { fields: keep, baseline: edit.conflict })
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
