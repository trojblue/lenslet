import type { PendingSidecarEdit } from './items'
import type { AcceptedAnnotation } from './sidecarReceipts'

type Fields = PendingSidecarEdit['fields']
type Before = NonNullable<PendingSidecarEdit['baseline']>
export type RecoveryEntry = [string, Fields, Before]
type Receipt = [string, AcceptedAnnotation]
export type AnnotationColumn = { id: string | null; name: string | null }
type RestoredColumn = AnnotationColumn & { edits: RecoveryEntry[]; receipts: Receipt[] }
type SavedColumn = AnnotationColumn & { edits: Iterable<RecoveryEntry>; receipts: Iterable<Receipt> }

// A table with only one candidate can have a name but no shared-link ID.
// Keep that source distinct from a directory or a different single option.
export function columnKey({ id, name }: AnnotationColumn): string | null {
  return id ?? (name === null ? null : `column:${name}`)
}

const KEY = 'lenslet.unsavedAnnotations'
// Recovery is a small, tab-local handoff during navigation. A large batch
// must never turn into an unbounded synchronous copy of the workspace.
const MAX_CHARS = 1_000_000
// A workspace change can offer a JSON download with the note on every
// photo. Bound that expansion too, even for malformed tab storage.
const MAX_NOTE_CHARS = 8_000_000

type NotePool = { texts: unknown[]; remaining: number }
type StoredFields = Omit<Fields, 'notes'> & { notes?: number }
type StoredReceipt = Omit<AcceptedAnnotation, 'fields' | 'before'> & {
  fields: StoredFields
  before: StoredFields
}
type StoredColumn = AnnotationColumn & {
  edits: [string, StoredFields, StoredFields][]
  receipts: [string, StoredReceipt][]
}

function tags(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(tag => typeof tag === 'string')
}

function restoreFields(value: unknown, group: boolean, pool: NotePool): value is Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  if ('notes' in value) {
    const id = value.notes
    if (typeof id !== 'number' || !Number.isInteger(id)) return false
    const text = pool.texts[id]
    if (typeof text !== 'string' || text.length > pool.remaining) return false
    pool.remaining -= text.length
    value.notes = text
  }
  return Object.entries(value).every(([key, field]) => {
    if (key === 'notes') return true
    if (key === 'star') return field === null || (Number.isInteger(field) && field >= 1 && field <= 5)
    if (key === 'tags') return tags(field)
      || (group && tags(field?.add) && tags(field?.remove) && Object.keys(field).length === 2)
    return false
  })
}

function restoreEntry(value: unknown, pool: NotePool): value is RecoveryEntry {
  if (!Array.isArray(value) || value.length !== 3) return false
  const [path, fields, before] = value
  if (typeof path !== 'string' || !path.startsWith('/') || path.length < 2) return false
  if (!restoreFields(fields, true, pool) || !restoreFields(before, false, pool)) return false
  const names = Object.keys(fields)
  return names.length > 0 && names.length === Object.keys(before).length && names.every(name => name in before)
}

function restoreReceipt(value: unknown, pool: NotePool): value is Receipt {
  if (!Array.isArray(value) || value.length !== 2) return false
  const [path, pending] = value
  if (!pending || Object.keys(pending).length !== 5) return false
  const { fields, before, epoch, eventId, version } = pending
  return restoreEntry([path, fields, before], pool)
    && typeof epoch === 'string' && !!epoch && Number.isSafeInteger(version) && version > 0
    && (eventId === null || (Number.isSafeInteger(eventId) && eventId > 0))
}

// Keep only what is needed to recognize an intervening change. In particular,
// a shared tag operation doesn't need any of the photo's independent tags.
export function editedBaseline(fields: Fields, baseline?: Before): Before {
  const before: Before = {}
  if (fields.notes !== undefined) before.notes = baseline?.notes ?? ''
  if (fields.star !== undefined) before.star = baseline?.star ?? null
  if (fields.tags !== undefined) {
    const tags = baseline?.tags ?? []
    const change = fields.tags
    before.tags = Array.isArray(change) ? tags : tags.filter(t => change.add.includes(t) || change.remove.includes(t))
  }
  return before
}

export function recoveryEntry(path: string, edit: PendingSidecarEdit): RecoveryEntry {
  return [path, edit.fields, editedBaseline(edit.fields, edit.baseline)]
}

function restoreColumn(value: unknown, pool: NotePool): value is RestoredColumn {
  if (!value || typeof value !== 'object') return false
  const { id, name, edits, receipts } = value as RestoredColumn
  return (id === null || (typeof id === 'string' && id.length > 0))
    && (name === null || typeof name === 'string')
    && Array.isArray(edits) && edits.every(entry => restoreEntry(entry, pool))
    && new Set(edits.map(([path]) => path)).size === edits.length
    && Array.isArray(receipts) && receipts.every(receipt => restoreReceipt(receipt, pool))
}

// Consume once before mounting. A writable tab may revisit several image
// columns, each with its own unresolved work at the very same paths.
export function takeSidecarRecovery(workspace: string | null): RestoredColumn[] {
  try {
    const storage = window.sessionStorage
    const raw = storage.getItem(KEY)
    if (!raw) return []
    storage.removeItem(KEY)
    if (!workspace || raw.length > MAX_CHARS) return []
    const saved = JSON.parse(raw)
    if (saved?.workspace !== workspace || !Array.isArray(saved.columns) || !Array.isArray(saved.notes)) return []
    const pool: NotePool = { texts: saved.notes, remaining: MAX_NOTE_CHARS }
    if (!saved.columns.every((column: unknown) => restoreColumn(column, pool))) return []
    const columns: RestoredColumn[] = saved.columns
    return new Set(columns.map(columnKey)).size === columns.length ? columns : []
  } catch {
    return []
  }
}

// A shared note can cover thousands of photos. Store each distinct text
// once, including the original values and unconfirmed server receipts.
function recoveryBuffer(length: number) {
  const notes = new Map<string, number>()
  const texts: string[] = []
  let remaining = MAX_NOTE_CHARS
  function pack({ notes: text, ...fields }: Fields | Before): StoredFields {
    if (text == null) return fields
    remaining -= text.length
    let id = notes.get(text)
    if (id === undefined) {
      id = texts.length
      length += text.length > MAX_CHARS ? MAX_CHARS : JSON.stringify(text).length + 1
      notes.set(text, id)
      texts.push(text)
    }
    return { ...fields, notes: id }
  }
  function append<T>(rows: T[], row: T) {
    length += JSON.stringify(row).length + 1
    if (remaining < 0 || length > MAX_CHARS) return false
    rows.push(row)
    return true
  }
  return { pack, append, texts }
}

export function storeSidecarRecovery(workspace: string, sources: SavedColumn[]): boolean {
  try {
    const storage = window.sessionStorage
    storage.removeItem(KEY)
    const columns: StoredColumn[] = sources.map(({ id, name }) => ({ id, name, edits: [], receipts: [] }))
    const { pack, append, texts } = recoveryBuffer(JSON.stringify({ workspace, columns, notes: [] }).length)
    for (const [i, source] of sources.entries()) {
      for (const [path, fields, before] of source.edits) {
        if (!append(columns[i].edits, [path, pack(fields), pack(before)])) return false
      }
    }
    // Keep unsubmitted work ahead of acknowledgements, even when a large
    // selection in another column fills the tab's handoff budget.
    const editTexts = texts.length
    let keepReceipts = true
    for (const [i, source] of sources.entries()) {
      for (const [path, record] of source.receipts) {
        const receipt = { ...record, fields: pack(record.fields), before: pack(record.before) }
        if (!append(columns[i].receipts, [path, receipt])) {
          keepReceipts = false
          break
        }
      }
      if (!keepReceipts) break
    }
    if (!keepReceipts) {
      texts.length = editTexts
      for (const column of columns) column.receipts = []
    }
    const pending = columns.filter(column => column.edits.length || column.receipts.length)
    if (pending.length) {
      storage.setItem(KEY, JSON.stringify({ workspace, columns: pending, notes: texts }))
      return true
    }
  } catch {
    // Storage may be blocked or full. Keep the normal unload warning.
  }
  return false
}

// A hidden tab can be suspended before pagehide. Either event can also
// come first on reload. Keep the handoff only while the tab is away.
export function bindSidecarHandoff(
  workspace: string, pending: () => SavedColumn[] | null, signal: AbortSignal,
) {
  let departed = false
  let staged = false
  let lastRefresh = -Infinity
  let queued: ReturnType<typeof setTimeout> | undefined
  function cancel() {
    if (queued !== undefined) clearTimeout(queued)
    queued = undefined
    lastRefresh = -Infinity
  }
  function clear() {
    if (!staged) return
    try { window.sessionStorage.removeItem(KEY) } catch { /* Storage is unavailable. */ }
    staged = false
  }
  function stage() {
    const sources = pending()
    if (sources) staged = storeSidecarRecovery(workspace, sources)
    else clear()
  }
  function refresh() {
    cancel()
    lastRefresh = performance.now()
    stage()
  }
  window.addEventListener('pagehide', event => {
    // A cached page resumes with its live queue and native undo history.
    departed = true
    cancel()
    if (event.persisted) clear()
    else stage()
  }, { signal })
  window.document.addEventListener('visibilitychange', () => {
    if (window.document.hidden) {
      if (!departed && !staged) stage()
    } else {
      departed = false
      cancel()
      clear()
    }
  }, { signal })
  // An in-flight edit can be accepted or superseded after the tab hides.
  // Refresh the staged copy immediately, coalescing bursts from bulk edits.
  window.document.addEventListener('freeze', () => {
    if (queued !== undefined) refresh()
  }, { signal })
  signal.addEventListener('abort', cancel, { once: true })
  return () => {
    if (!staged || departed || !window.document.hidden || queued !== undefined) return
    const wait = 200 - (performance.now() - lastRefresh)
    if (wait > 0) queued = setTimeout(refresh, wait)
    else refresh()
  }
}
