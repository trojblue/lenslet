import { RotateCcw, X } from 'lucide-react'
import { useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import type { EmbeddingSpec, EmbeddingRejected, EmbeddingSearchRequest } from '../../lib/types'
import { useModalDialog } from '../../shared/hooks/useModalDialog'
import { FetchError, isImageColumnError } from '../../lib/fetcher'

interface SimilarityModalProps {
  embeddings: EmbeddingSpec[]
  rejected?: EmbeddingRejected[]
  selectedPath: string | null
  initialSearch?: { embedding: string; path: string; limit: number; minimum: number | null }
  embeddingsLoading?: boolean
  embeddingsError?: string | null
  onClose: () => void
  onSearch: (req: EmbeddingSearchRequest) => Promise<boolean>
}

type QueryMode = 'path' | 'vector'
type Field = QueryMode | 'limit' | 'score'
type SearchError = { field?: Field; message: string }

// Removing an editor from layout clears its native undo history in Firefox.
const inactiveEditor = 'invisible h-0 overflow-clip'

function vectorError(vector: string, dimension: number): string | null {
  if (!vector) return 'Paste a vector to search.'
  try {
    if (atob(vector).length !== dimension * Float32Array.BYTES_PER_ELEMENT) {
      return `Use a vector with ${dimension} float32 values.`
    }
  } catch {
    return 'Enter a valid base64 vector.'
  }
  return null
}

function searchError(error: unknown, field: QueryMode): SearchError {
  if (error instanceof FetchError) {
    if (error.status === 404 && field === 'path') {
      return { field, message: 'Image not found. Check the path or use the selected image.' }
    }
    if (error.status === 400 || error.status === 422) {
      return { field, message: field === 'path'
        ? 'Choose an image with an embedding in this column.'
        : 'Use a nonzero vector of finite float32 values.' }
    }
  }
  return { message: 'Search failed. Try again.' }
}

export default function SimilarityModal({
  embeddings,
  rejected = [],
  selectedPath,
  initialSearch,
  embeddingsLoading = false,
  embeddingsError,
  onClose,
  onSearch,
}: SimilarityModalProps) {
  const dialog = useModalDialog(true)
  const form = useRef<HTMLFormElement>(null)
  const pathInput = useRef<HTMLInputElement>(null)
  const restoringPath = useRef(false)
  const submittedFrom = useRef<HTMLElement | null>(null)
  const pending = useRef(false)
  const [embeddingName, setEmbeddingName] = useState(initialSearch?.embedding ?? '')
  const [mode, setMode] = useState<QueryMode>(() => initialSearch || selectedPath ? 'path' : 'vector')
  const [path, setPath] = useState(initialSearch?.path ?? selectedPath ?? '')
  const [vector, setVector] = useState('')
  const [limit, setLimit] = useState(String(initialSearch?.limit ?? 50))
  const [score, setScore] = useState(String(initialSearch?.minimum ?? ''))
  const [error, setError] = useState<SearchError | null>(null)
  const [busy, setBusy] = useState(false)
  const embedding = embeddings.find((item) => item.name === embeddingName) ?? embeddings[0]
  const prefilledPath = path === selectedPath || path === initialSearch?.path ? path : null

  useLayoutEffect(() => {
    // Long run paths often differ only at the end. Keep that end visible
    // through a resize, but leave an active edit and its caret alone.
    const input = pathInput.current
    if (!input || mode !== 'path' || !prefilledPath) return
    const showEnd = () => {
      if (restoringPath.current) {
        restoringPath.current = false
        input.focus()
      } else if (input === document.activeElement) return
      input.scrollLeft = input.scrollWidth
    }
    showEnd()
    const observer = new ResizeObserver(showEnd)
    observer.observe(input)
    return () => observer.disconnect()
  }, [mode, prefilledPath])

  useLayoutEffect(() => {
    // Back can leave the viewer while preserving the exact same filters.
    // Retire a submitted search even on that hash-only traversal.
    window.addEventListener('popstate', onClose)
    return () => {
      pending.current = false
      window.removeEventListener('popstate', onClose)
    }
  }, [onClose])

  useLayoutEffect(() => {
    if (!error || !dialog.current?.open) return
    // Disabling the form can drop focus. Respect a move to Close while
    // the request was pending, even when the server rejects a field.
    const active = document.activeElement
    if (active && active !== document.body && active !== dialog.current && active !== submittedFrom.current) return
    const target = error.field ? form.current?.elements.namedItem(error.field) : submittedFrom.current
    // Firefox may otherwise hide the ring after a pointer-opened dialog.
    if (target instanceof HTMLElement) target.focus({ focusVisible: true } as FocusOptions)
    if (error.field) document.getElementById('similarity-error')?.scrollIntoView({ block: 'nearest' })
  }, [dialog, error])

  function fieldProps(field: Field) {
    const invalid = error?.field === field
    return {
      name: field,
      id: `similarity-${field}`,
      'aria-invalid': invalid || undefined,
      'aria-describedby': invalid ? 'similarity-error' : undefined,
    }
  }

  function fieldError(field: Field) {
    return error?.field === field && (
      <span className="similarity-error" id="similarity-error" role="alert">{error.message}</span>
    )
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!embedding || pending.current) return
    submittedFrom.current = event.currentTarget.querySelector<HTMLElement>(':focus')
      ?? (event.nativeEvent as SubmitEvent).submitter
    const topK = Number(limit)
    const minScore = score.trim() ? Number(score) : null
    const trimmedPath = path.trim()
    const trimmedVector = vector.replace(/\s/g, '')
    if (mode === 'path' && !trimmedPath) return setError({ field: mode, message: 'Enter an image path.' })
    if (mode === 'vector') {
      const message = vectorError(trimmedVector, embedding.dimension)
      if (message) return setError({ field: mode, message })
    }
    if (!Number.isInteger(topK) || topK < 1 || topK > 1000) {
      return setError({ field: 'limit', message: 'Enter a whole number from 1 to 1,000.' })
    }
    if (minScore !== null && !Number.isFinite(minScore)) {
      return setError({ field: 'score', message: 'Enter a number or leave this empty.' })
    }

    pending.current = true
    setBusy(true)
    setError(null)
    try {
      const applied = await onSearch({
        embedding: embedding.name,
        query: mode === 'path'
          ? { kind: 'path', path: trimmedPath }
          : { kind: 'vector', vector_b64: trimmedVector },
        top_k: topK,
        min_score: minScore,
      })
      if (applied && pending.current) onClose()
    } catch (reason) {
      if (!pending.current) return
      if (isImageColumnError(reason)) onClose()
      else setError(searchError(reason, mode))
    } finally {
      if (pending.current) setBusy(false)
      pending.current = false
    }
  }

  return (
    <dialog
      ref={dialog}
      className="ui-dialog similarity-modal-shell"
      aria-labelledby="similarity-title"
      onClose={(event) => {
        if (!event.currentTarget.open) onClose()
      }}
    >
      <header className="similarity-modal-header">
        <h2 id="similarity-title">Find similar</h2>
        <button type="button" className="btn btn-icon btn-ghost" aria-label="Close" onClick={onClose} data-dismiss-overlay>
          <X size={18} aria-hidden />
        </button>
      </header>
      <form
        ref={form}
        onSubmit={submit}
        noValidate
        onChange={() => setError(null)}
        onKeyDown={(event) => {
          if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
            event.preventDefault()
            event.currentTarget.requestSubmit()
          }
        }}
      >
        <div className="similarity-modal-body scrollbar-thin">
          <fieldset disabled={busy}>
            <div className="similarity-embedding">
              <label htmlFor="similarity-embedding">Embedding</label>
              {embedding && <span>{embedding.dimension} dimensions, {embedding.metric}</span>}
              <select
                className="ui-select"
                id="similarity-embedding"
                value={embedding?.name ?? ''}
                disabled={!embeddings.length}
                onChange={(event) => setEmbeddingName(event.target.value)}
              >
                {!embedding && <option>{embeddingsLoading ? 'Loading…' : 'No embeddings'}</option>}
                {embeddings.map((item) => <option key={item.name} value={item.name}>{item.name}</option>)}
              </select>
            </div>
            <div className="similarity-mode" role="group" aria-label="Search using">
              {(['path', 'vector'] as const).map((kind) => (
                <button
                  key={kind}
                  type="button"
                  aria-pressed={mode === kind}
                  onClick={() => {
                    setMode(kind)
                    setError(null)
                  }}
                >
                  {kind === 'path' ? 'Selected image' : 'Vector input'}
                </button>
              ))}
            </div>
            <div className="similarity-modal-query">
              <div className={mode === 'path' ? undefined : inactiveEditor}>
                <label htmlFor="similarity-path">Image path</label>
                <div className="similarity-path">
                  <input
                    {...fieldProps('path')}
                    ref={pathInput}
                    className="input"
                    value={path}
                    onChange={(event) => setPath(event.target.value)}
                    spellCheck={false}
                    autoComplete="off"
                  />
                  {selectedPath && path !== selectedPath && (
                    <button
                      type="button"
                      className="btn btn-icon btn-ghost"
                      title="Use selected image"
                      aria-label="Use selected image"
                      onClick={() => {
                        restoringPath.current = true
                        setPath(selectedPath)
                        setError(null)
                      }}
                    >
                      <RotateCcw size={16} aria-hidden />
                    </button>
                  )}
                </div>
              </div>
              <div className={mode === 'vector' ? undefined : inactiveEditor}>
                <label htmlFor="similarity-vector">Vector (base64 float32)</label>
                <textarea
                  {...fieldProps('vector')}
                  className="ui-textarea"
                  value={vector}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder="Paste a little-endian vector"
                  onChange={(event) => setVector(event.target.value)}
                />
              </div>
              {fieldError(mode)}
            </div>
            <div className="similarity-limits">
              <div>
                <label htmlFor="similarity-limit">Result limit</label>
                <input
                  {...fieldProps('limit')}
                  type="number"
                  min={1}
                  max={1000}
                  step={1}
                  className="input"
                  value={limit}
                  onChange={(event) => setLimit(event.target.value)}
                />
                {fieldError('limit')}
              </div>
              <div>
                <label htmlFor="similarity-score">Minimum score</label>
                <input
                  {...fieldProps('score')}
                  className="input"
                  inputMode="decimal"
                  value={score}
                  placeholder="Optional"
                  onChange={(event) => setScore(event.target.value)}
                />
                {fieldError('score')}
              </div>
            </div>
            {rejected.length > 0 && (
              <details>
                <summary>Skipped columns ({rejected.length})</summary>
                {rejected.map((item) => <p key={item.name}><strong>{item.name}</strong>{item.reason}</p>)}
              </details>
            )}
          </fieldset>
        </div>
        <footer className="similarity-modal-footer">
          <div className="similarity-modal-status">
            {(embeddingsError || (error && !error.field)) && (
              <div className="similarity-error" role="alert">{embeddingsError || error?.message}</div>
            )}
          </div>
          <button
            data-initial-focus
            type="submit"
            className="btn btn-primary"
            disabled={!embedding || busy}
            aria-busy={busy || undefined}
          >
            {busy ? 'Searching…' : 'Find similar'}
          </button>
        </footer>
      </form>
    </dialog>
  )
}
