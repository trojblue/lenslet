import { editedBaseline, type EditBaseline as Before, type PendingSidecarEdit, type UpdateFields as Fields } from './sidecarEdits'
import type { AcceptedAnnotation } from './sidecarReceipts'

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

type TextPool = { texts: unknown[]; remaining: number }
type StoredFields = Omit<Fields, 'notes'> & { notes?: number }
type StoredReceipt = [
  path: string, fields: StoredFields, before: StoredFields, epochIndex: number, eventId: number | null, version: number,
]
type StoredColumn = AnnotationColumn & {
  edits: [string, StoredFields, StoredFields][]
  receipts: StoredReceipt[]
}

// The download merges edits and receipts into one proposal per photo and
// image column. Any pending note could survive, but baselines never export.
function columnNoteBudget(pool: TextPool) {
  const longest = new Map<string, number>()
  return (path: string, { notes }: Fields, unique = false) => {
    if (!notes && !unique) return true
    const previous = longest.get(path)
    if (unique && previous !== undefined) return false
    const length = notes?.length ?? 0
    if (previous !== undefined && length <= previous) return true
    pool.remaining -= length - (previous ?? 0)
    longest.set(path, length)
    return pool.remaining >= 0
  }
}

function tags(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(tag => typeof tag === 'string')
}

function restoreFields(value: unknown, group: boolean, pool: TextPool): value is Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  if ('notes' in value) {
    const id = value.notes
    if (typeof id !== 'number' || !Number.isInteger(id)) return false
    const text = pool.texts[id]
    if (typeof text !== 'string') return false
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

function restoreEntry(value: unknown, pool: TextPool): value is RecoveryEntry {
  if (!Array.isArray(value) || value.length !== 3) return false
  const [path, fields, before] = value
  if (typeof path !== 'string' || !path.startsWith('/') || path.length < 2) return false
  if (!restoreFields(fields, true, pool) || !restoreFields(before, false, pool)) return false
  const names = Object.keys(fields)
  return names.length > 0 && names.length === Object.keys(before).length && names.every(name => name in before)
}

function restoreReceipt(value: unknown, pool: TextPool): Receipt | null {
  if (!Array.isArray(value) || value.length !== 6) return null
  const [path, fields, before, epochIndex, eventId, version] = value
  const epoch = pool.texts[epochIndex]
  if (!Number.isInteger(epochIndex) || typeof epoch !== 'string' || !epoch) return null
  if (!Number.isSafeInteger(version) || version <= 0) return null
  if (eventId !== null && (!Number.isSafeInteger(eventId) || eventId <= 0)) return null
  if (!restoreEntry([path, fields, before], pool)) return null
  return [path, { fields, before, epoch, eventId, version }]
}

export function recoveryEntry(path: string, edit: PendingSidecarEdit): RecoveryEntry {
  return [path, edit.fields, editedBaseline(edit.fields, edit.baseline)]
}

function restoreColumn(value: unknown, pool: TextPool): value is RestoredColumn {
  if (!value || typeof value !== 'object') return false
  const column = value as RestoredColumn
  const { id, name, edits, receipts } = column
  if (id !== null && (typeof id !== 'string' || !id)) return false
  if (name !== null && typeof name !== 'string') return false
  if (!Array.isArray(edits) || !Array.isArray(receipts)) return false
  const fits = columnNoteBudget(pool)
  if (!edits.every(entry => restoreEntry(entry, pool) && fits(entry[0], entry[1], true))) return false
  for (const [i, row] of receipts.entries()) {
    const receipt = restoreReceipt(row, pool)
    if (!receipt || !fits(receipt[0], receipt[1].fields)) return false
    receipts[i] = receipt
  }
  return true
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
    if (saved?.workspace !== workspace || !Array.isArray(saved.columns) || !Array.isArray(saved.texts)) return []
    const pool: TextPool = { texts: saved.texts, remaining: MAX_NOTE_CHARS }
    if (!saved.columns.every((column: unknown) => restoreColumn(column, pool))) return []
    const columns: RestoredColumn[] = saved.columns
    return new Set(columns.map(columnKey)).size === columns.length ? columns : []
  } catch {
    return []
  }
}

// Thousands of edits can share both a caption and a writer epoch.
function recoveryBuffer(length: number) {
  const ids = new Map<string, number>()
  const texts: string[] = []
  function intern(text: string) {
    let id = ids.get(text)
    if (id === undefined) {
      id = texts.length
      length += text.length > MAX_CHARS ? MAX_CHARS : JSON.stringify(text).length + 1
      ids.set(text, id)
      texts.push(text)
    }
    return id
  }
  function pack({ notes, ...fields }: Fields | Before): StoredFields {
    return notes == null ? fields : { ...fields, notes: intern(notes) }
  }
  function append<T>(rows: T[], row: T) {
    length += JSON.stringify(row).length + 1
    if (length > MAX_CHARS) return false
    rows.push(row)
    return true
  }
  return { pack, append, texts, intern }
}

export function storeSidecarRecovery(workspace: string, sources: SavedColumn[]): boolean {
  try {
    const storage = window.sessionStorage
    storage.removeItem(KEY)
    const columns: StoredColumn[] = sources.map(({ id, name }) => ({ id, name, edits: [], receipts: [] }))
    const { pack, append, texts, intern } = recoveryBuffer(JSON.stringify({ workspace, columns, texts: [] }).length)
    const pool = { texts, remaining: MAX_NOTE_CHARS }
    const fits = sources.map(() => columnNoteBudget(pool))
    for (const [i, source] of sources.entries()) {
      for (const [path, fields, before] of source.edits) {
        if (!fits[i](path, fields) || !append(columns[i].edits, [path, pack(fields), pack(before)])) return false
      }
    }
    // Keep unsubmitted work ahead of acknowledgements, even when a large
    // selection in another column fills the tab's handoff budget.
    const editTexts = texts.length
    let keepReceipts = true
    for (const [i, source] of sources.entries()) {
      for (const [path, { fields, before, epoch, eventId, version }] of source.receipts) {
        const row: StoredReceipt = [path, pack(fields), pack(before), intern(epoch), eventId, version]
        if (!fits[i](path, fields) || !append(columns[i].receipts, row)) {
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
      storage.setItem(KEY, JSON.stringify({ workspace, columns: pending, texts }))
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
