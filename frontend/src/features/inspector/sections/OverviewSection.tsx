import type { ComponentProps, JSX } from 'react'
import { formatBytes } from '../../../lib/util'
import type { InspectorWidgetId } from '../model/inspectorWidgetOrder'
import { InspectorSection } from './InspectorSection'
import { SelectionExportSection } from './SelectionExportSection'

type OverviewSectionProps = ComponentProps<typeof SelectionExportSection> & {
  open: boolean
  onToggle: () => void
  totalSize: number
  sortableId?: InspectorWidgetId
  sortableEnabled?: boolean
}

export function OverviewSection({
  open,
  onToggle,
  selectedCount,
  totalSize,
  sortableId,
  sortableEnabled = false,
  ...exportControls
}: OverviewSectionProps): JSX.Element {
  return (
    <InspectorSection
      title="Selection"
      open={open}
      onToggle={onToggle}
      sortableId={sortableId}
      sortableEnabled={sortableEnabled}
      actions={(
        <div className="selection-summary">
          <span>{selectedCount.toLocaleString()} files</span>
          {totalSize > 0 && <span>{formatBytes(totalSize)}</span>}
        </div>
      )}
    >
      <SelectionExportSection selectedCount={selectedCount} {...exportControls} />
    </InspectorSection>
  )
}
