import { useRef } from 'react'

interface ScoreFormulaProps {
  code: string
  editing: boolean
  updating: boolean
  invalid: boolean
  onEdit: (code: string) => void
  onUpdate: () => void
  onRevert: () => void
}

export default function ScoreFormula({
  code, editing, updating, invalid, onEdit, onUpdate, onRevert,
}: ScoreFormulaProps) {
  const input = useRef<HTMLTextAreaElement>(null)
  const update = () => {
    if (!editing || !code.trim()) return
    input.current?.focus({ preventScroll: true })
    onUpdate()
  }
  const revert = () => {
    if (!editing) return
    input.current?.focus({ preventScroll: true })
    onRevert()
  }
  return (
    <div className="score-formula">
      <label className="ui-subsection-title" htmlFor="derived-formula-code">Formula</label>
      <textarea
        ref={input}
        id="derived-formula-code"
        className="ui-textarea scrollbar-thin"
        data-derived-formula-code
        data-formula-mode={updating ? 'updating' : editing ? 'draft' : 'current'}
        aria-describedby="derived-score-status"
        aria-invalid={invalid || undefined}
        aria-busy={updating || undefined}
        value={code}
        spellCheck={false}
        onChange={(event) => onEdit(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (!editing || event.nativeEvent.isComposing) return
          if (event.key === 'Escape') revert()
          else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) update()
          else return
          event.preventDefault()
          event.stopPropagation()
        }}
      />
      {(editing || updating) && (
        <>
          <button
            type="button"
            className="btn btn-xs"
            data-derived-formula-apply
            disabled={!code.trim()}
            aria-busy={updating || undefined}
            aria-disabled={updating || undefined}
            aria-keyshortcuts="Control+Enter Meta+Enter"
            onClick={update}
          >
            {updating ? 'Updating…' : 'Update terms'}
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            data-derived-formula-use-current
            aria-disabled={updating || undefined}
            aria-keyshortcuts="Escape"
            onClick={revert}
          >
            Revert
          </button>
        </>
      )}
    </div>
  )
}
