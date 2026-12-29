import { Check, Undo2 } from 'lucide-react'
import type { PointerEvent } from 'react'
import { useMetricPanelScroll } from '../hooks/useMetricPanelScroll'

interface ScoreFormulaProps {
  active: boolean
  code: string
  termCount: number
  editing: boolean
  updating: boolean
  invalid: boolean
  onEdit: (code: string) => void
  onUpdate: () => void
  onRevert: () => void
}

export default function ScoreFormula({
  active, code, termCount, editing, updating, invalid, onEdit, onUpdate, onRevert,
}: ScoreFormulaProps) {
  const input = useMetricPanelScroll<HTMLTextAreaElement>(active, code)
  // Reserve a line for the name and intercept, then one per displayed term.
  // Typing and validation must leave the preview and actions in place.
  const rows = Math.min(5, Math.max(3, termCount + 1))
  // Both actions disappear on success. Keep focus out of them while waiting.
  const pendingAction = updating ? {
    'aria-disabled': true,
    tabIndex: -1,
    onPointerDown: (event: PointerEvent) => event.preventDefault(),
  } : {}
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
        rows={rows}
        autoCapitalize="none"
        autoCorrect="off"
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
            aria-label={updating ? 'Updating terms' : 'Update terms'}
            title="Update terms"
            aria-busy={updating || undefined}
            aria-keyshortcuts="Control+Enter Meta+Enter"
            {...pendingAction}
            onClick={update}
          >
            <Check size={16} aria-hidden />
            <span className={updating ? 'invisible' : undefined}>Update<span className="score-action-object"> terms</span></span>
            <span className={updating ? undefined : 'invisible'}>Updating…</span>
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            data-derived-formula-use-current
            aria-label="Revert"
            title="Revert"
            aria-keyshortcuts="Escape"
            {...pendingAction}
            onClick={revert}
          >
            <Undo2 size={16} aria-hidden />
            <span>Revert</span>
          </button>
        </>
      )}
    </div>
  )
}
