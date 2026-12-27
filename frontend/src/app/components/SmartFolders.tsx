import { useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { Bookmark, BookmarkPlus, Download, RotateCw } from 'lucide-react'
import FolderName from '../../features/folders/FolderName'
import type { useSmartFolders } from '../hooks/useSmartFolders'
import type { SavedView } from '../../lib/types'
import { containsCredentials } from '../routing/private'

export type SmartFolderControls = ReturnType<typeof useSmartFolders>
type Props = {
  controls: SmartFolderControls
  canCreate: boolean
  hasSelection: boolean
  resultCount: number | null
}

const INITIAL_ROWS = 3
const DUPLICATE_NAME = 'This name is already in use.'
type FolderError = { message: string; invalid: boolean }

function visibleRows(views: SavedView[], activeId: string | null, expanded: boolean) {
  if (expanded || views.length <= INITIAL_ROWS) return views
  const rows = views.slice(0, INITIAL_ROWS)
  const active = activeId && views.find(view => view.id === activeId)
  if (active && !rows.includes(active)) rows[INITIAL_ROWS - 1] = active
  return rows
}

export default function SmartFolders({ controls, canCreate, hasSelection, resultCount }: Props): JSX.Element {
  const { views, activateView, saveView, retained, loading, failed, retry, canWrite } = controls
  // Similarity results temporarily replace the saved view's membership and order.
  const activeViewId = canCreate ? controls.activeViewId : null
  const waiting = loading || (retained && !failed)
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState('')
  const [error, setError] = useState<FolderError | null>(null)
  const [exportOnly, setExportOnly] = useState(false)
  const [exported, setExported] = useState(false)
  const [busy, setBusy] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const newButton = useRef<HTMLButtonElement>(null)
  const activeRow = useRef<HTMLButtonElement>(null)
  const form = useRef<HTMLFormElement>(null)
  const nameInput = useRef<HTMLInputElement>(null)
  const submitting = useRef(false)
  const returnFocus = useRef<'trigger' | 'saved' | null>(null)
  const rows = visibleRows(views, activeViewId, expanded)
  const ActionIcon = failed ? RotateCw : canWrite ? BookmarkPlus : Download
  const title = failed ? 'Retry' : canWrite ? 'Save view' : 'Export view'
  const failure = views.length ? 'Couldn’t refresh folders' : 'Couldn’t load smart folders'
  const share = canWrite && !exportOnly
  const notice = editing && share ? controls.sharing() : null
  const explainOrder = hasSelection && !notice?.blocked
  const description = explainOrder ? 'smart-folder-order smart-folder-scope' : 'smart-folder-scope'
  const unavailable = busy || waiting || failed || !!notice?.blocked

  useLayoutEffect(() => {
    // Short windows may fit fewer rows than the collapsed list.
    activeRow.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeViewId, expanded])

  useLayoutEffect(() => {
    if (editing || !returnFocus.current) return
    const target = returnFocus.current === 'saved' ? activeRow.current ?? newButton.current : newButton.current
    target?.focus()
    returnFocus.current = null
  }, [editing])

  function reset(saved = false) {
    if (form.current?.contains(document.activeElement)) {
      returnFocus.current = saved ? 'saved' : 'trigger'
    }
    setEditing(false)
    setExportOnly(false)
    setName('')
    setError(null)
  }

  function invalidName(message: string) {
    setError({ message, invalid: true })
    if (form.current?.contains(document.activeElement)) nameInput.current?.focus()
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting.current || unavailable || !canCreate) return
    const label = name.trim()
    if (!label) return invalidName('Enter a folder name.')
    if (share && containsCredentials(label)) return invalidName('Remove passwords or tokens.')
    if (views.some((view) => view.name.trim().toLowerCase() === label.toLowerCase())) {
      return invalidName(DUPLICATE_NAME)
    }
    setError(null)
    submitting.current = true
    setBusy(true)
    try {
      const result = await saveView(label, exportOnly)
      if (result === 'conflict') return invalidName(DUPLICATE_NAME)
      if (result === 'denied') {
        setExportOnly(true)
        setError({ message: 'Save denied. Export a copy.', invalid: false })
        return
      }
      setExported(result === 'exported')
      reset(result === 'saved')
    } catch {
      setError({
        message: share ? 'Couldn’t save this folder.' : 'Couldn’t export this folder.',
        invalid: false,
      })
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  return (
    <section
      className="smart-folders scrollbar-thin"
      aria-label="Smart folders"
      aria-busy={waiting}
      hidden={!canCreate && !views.length && !failed && !loading}
    >
      <header>
        {failed ? <p role="alert" className="text-danger">{failure}</p> : <h2>Smart folders</h2>}
        {(failed || (canCreate && !editing)) && (
          <button
            type="button"
            className="gallery-tool"
            aria-label={title}
            title={title}
            ref={newButton}
            aria-disabled={waiting}
            onClick={() => {
              if (waiting) return
              if (failed) {
                retry()
                // This action disappears on success when a draft is open.
                nameInput.current?.focus()
                return
              }
              setEditing(true)
              setExportOnly(!canWrite)
              setExported(false)
            }}
          >
            <ActionIcon size={15} aria-hidden /><span>{title}</span>
          </button>
        )}
      </header>
      {editing && (
        <form
          ref={form}
          hidden={!canCreate}
          onSubmit={submit}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing || busy) return
            event.stopPropagation()
            reset()
          }}
        >
          <label htmlFor="smart-folder-name">Folder name</label>
          <input
            id="smart-folder-name"
            className="input"
            ref={nameInput}
            value={name}
            onChange={(event) => { setName(event.target.value); setError(null) }}
            aria-invalid={error?.invalid ?? false}
            aria-describedby={error ? `smart-folder-error ${description}` : description}
            readOnly={busy}
            autoFocus
          />
          <div className="smart-folder-feedback">
            <p id="smart-folder-error" role="alert" className="text-danger">{error?.message}</p>
            {explainOrder && (
              <p id="smart-folder-order" className={error ? 'sr-only' : 'text-muted'}>
                {resultCount != null && resultCount > 1
                  ? `All ${resultCount.toLocaleString()} results in gallery order.`
                  : 'All results in gallery order.'}
              </p>
            )}
          </div>
          <p id="smart-folder-scope" className={notice ? notice.blocked ? 'text-danger' : 'text-muted' : 'sr-only'}>
            {notice?.message ?? (share ? 'Everyone with access can use this folder.' : 'Downloads a local JSON file.')}
          </p>
          <div className="flex flex-wrap justify-end gap-1">
            <button type="button" className="btn btn-ghost" onClick={() => reset()} disabled={busy}>Cancel</button>
            <button
              type="submit"
              className="btn btn-primary"
              aria-disabled={unavailable}
              aria-busy={busy || undefined}
              aria-describedby={explainOrder || notice ? description : undefined}
            >
              <span className={busy ? 'invisible' : undefined}>{share ? 'Save shared folder' : 'Export JSON'}</span>
              {busy && <span>{share ? 'Saving…' : 'Exporting…'}</span>}
            </button>
          </div>
        </form>
      )}
      {exported && <p role="status" className="p-2 text-muted">Downloaded smart folders as JSON.</p>}
      {rows.length > 0 && (
        <div className="saved-views scrollbar-thin">
          {rows.map((view) => (
            <button
              key={view.id}
              type="button"
              ref={view.id === activeViewId ? activeRow : undefined}
              className="saved-view"
              title={view.name}
              aria-label={view.name}
              aria-pressed={view.id === activeViewId}
              onClick={() => { setExported(false); activateView(view) }}
            >
              <Bookmark size={14} aria-hidden /><FolderName name={view.name} />
            </button>
          ))}
        </div>
      )}
      {views.length > INITIAL_ROWS && (
        <button type="button" className="gallery-tool" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? 'Show less' : `Show ${(views.length - rows.length).toLocaleString()} more`}
        </button>
      )}
    </section>
  )
}
