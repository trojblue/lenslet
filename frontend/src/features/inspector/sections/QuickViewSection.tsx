import React from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { CopyRow } from './CopyRow'
import type { InspectorWidgetId } from '../model/inspectorWidgetOrder'
import type { QuickViewRow } from '../model/quickViewFields'
import { InspectorSection } from './InspectorSection'

interface QuickViewSectionProps {
  open: boolean
  onToggle: () => void
  rows: QuickViewRow[]
  quickViewCopiedRowId: string | null
  onCopyQuickViewValue: (rowId: string, value: string) => void
  quickViewCustomPathsDraft: string
  onQuickViewCustomPathsDraftChange: (value: string) => void
  onSaveQuickViewCustomPaths?: () => void
  quickViewCustomPathsError: string | null
  statusMessage?: string | null
  sortableId?: InspectorWidgetId
  sortableEnabled?: boolean
}

function QuickViewSectionComponent({
  open,
  onToggle,
  rows,
  quickViewCopiedRowId,
  onCopyQuickViewValue,
  quickViewCustomPathsDraft,
  onQuickViewCustomPathsDraftChange,
  onSaveQuickViewCustomPaths,
  quickViewCustomPathsError,
  statusMessage = null,
  sortableId,
  sortableEnabled = false,
}: QuickViewSectionProps): JSX.Element {
  const [customPathsOpen, setCustomPathsOpen] = React.useState(false)
  const errorId = React.useId()
  const Chevron = customPathsOpen ? ChevronDown : ChevronRight

  return (
    <InspectorSection
      title="Quick View"
      open={open}
      onToggle={onToggle}
      sortableId={sortableId}
      sortableEnabled={sortableEnabled}
      actions={statusMessage && <span role="status" className="inspector-error" title={statusMessage}>Unavailable</span>}
    >
      <div className="inspector-rows">
        {rows.map((row) => (
          <CopyRow
            key={row.id}
            id={`quick:${row.id}`}
            label={row.label}
            source={row.sourcePath}
            value={row.value}
            copyText={row.copyText}
            copied={quickViewCopiedRowId === row.id}
            onCopy={(text) => onCopyQuickViewValue(row.id, text)}
            kind="quick"
          />
        ))}
      </div>

      <div>
        <button
          type="button"
          className="inspector-subtoggle"
          onClick={() => setCustomPathsOpen((prev) => !prev)}
          aria-expanded={customPathsOpen}
          aria-label="Toggle custom JSON paths"
        >
          <Chevron size={15} aria-hidden />
          <span>Custom JSON paths</span>
        </button>
        {customPathsOpen && (
          <div className="space-y-2">
            <textarea
              className="ui-textarea inspector-input w-full h-20 scrollbar-thin"
              value={quickViewCustomPathsDraft}
              onChange={(event) => onQuickViewCustomPathsDraftChange(event.target.value)}
              placeholder={'quick_fields.parameters\nfound_text_chunks[0].keyword'}
              aria-label="Quick View custom JSON paths"
              aria-invalid={!!quickViewCustomPathsError}
              aria-describedby={quickViewCustomPathsError ? errorId : undefined}
            />
            <div className="flex items-center justify-between gap-2">
              <div className="text-[11px] text-muted">One path per line</div>
              <button
                type="button"
                className="btn btn-sm"
                aria-disabled={!onSaveQuickViewCustomPaths || undefined}
                onClick={onSaveQuickViewCustomPaths}
              >
                Save fields
              </button>
            </div>
            {quickViewCustomPathsError && (
              <div id={errorId} role="alert" className="text-xs text-danger break-words">{quickViewCustomPathsError}</div>
            )}
          </div>
        )}
      </div>
    </InspectorSection>
  )
}

export const QuickViewSection = React.memo(QuickViewSectionComponent)

QuickViewSection.displayName = 'QuickViewSection'
