import React from 'react'
import { RotateCw } from 'lucide-react'
import { CompareMatrixTable } from './CompareMatrixTable'
import type {
  CompareMetadataColumn,
  CompareMetadataMatrixResult,
} from '../model/metadataCompare'
import type { InspectorWidgetId } from '../model/inspectorWidgetOrder'
import { FileInfoToggle } from './FileInfoToggle'
import { InspectorSection } from './InspectorSection'
import { SkipMetadataValues } from './SkipMetadataValues'

type CompareMetaState = 'idle' | 'loading' | 'loaded' | 'error'

interface CompareMetadataSectionProps {
  open: boolean
  onToggle: () => void
  compareMetaState: CompareMetaState
  compareMetaPending?: boolean
  showCompareLoadingCopy?: boolean
  compareMetaError: string | null
  compareColumns: CompareMetadataColumn[]
  hasPilInfo: boolean
  compareIncludePilInfo: boolean
  onToggleCompareIncludePilInfo: () => void
  onReload: () => void
  compareCopiedPath: string | null
  onCopyCompareValue: (pathLabel: string, copyText: string) => void
  compareMatrix: CompareMetadataMatrixResult | null
  compareSelectionTruncatedCount: number
  sortableId?: InspectorWidgetId
  sortableEnabled?: boolean
}

function CompareMetadataSectionComponent({
  open,
  onToggle,
  compareMetaState,
  compareMetaPending = compareMetaState === 'loading',
  showCompareLoadingCopy = false,
  compareMetaError,
  compareColumns,
  hasPilInfo,
  compareIncludePilInfo,
  onToggleCompareIncludePilInfo,
  onReload,
  compareCopiedPath,
  onCopyCompareValue,
  compareMatrix,
  compareSelectionTruncatedCount,
  sortableId,
  sortableEnabled = false,
}: CompareMetadataSectionProps): JSX.Element {
  const compareMetaLoaded = compareMetaState === 'loaded'
  // Even an empty result needs a second line below the selection summary.
  const truncated = compareSelectionTruncatedCount > 0
  const unavailable = !compareMatrix?.summary.totalRows
  const emptyMessage = unavailable
    ? hasPilInfo && !compareIncludePilInfo ? 'Only file info is available.' : 'No embedded metadata.'
    : 'No differences found.'
  const keepRowsInert = React.useCallback((node: HTMLDivElement | null) => {
    node?.toggleAttribute('inert', compareMetaPending)
  }, [compareMetaPending])

  return (
    <InspectorSection
      title="Metadata differences"
      open={open}
      onToggle={onToggle}
      sortableId={sortableId}
      sortableEnabled={sortableEnabled}
      actions={compareMetaState !== 'idle' && (
        <div className="metadata-actions">
          {hasPilInfo && compareMetaLoaded && (
            <FileInfoToggle
              shown={open && compareIncludePilInfo}
              disabled={compareMetaPending}
              onToggle={() => {
                if (!open) onToggle()
                if (open || !compareIncludePilInfo) onToggleCompareIncludePilInfo()
              }}
            />
          )}
          <button
            type="button"
            className="btn btn-sm btn-ghost btn-icon"
            onClick={compareMetaPending ? undefined : onReload}
            aria-disabled={compareMetaPending || undefined}
            aria-busy={compareMetaPending || undefined}
            aria-label="Reload metadata"
            title="Reload metadata"
          >
            <RotateCw size={15} aria-hidden />
          </button>
        </div>
      )}
    >
      <div className="metadata-feedback metadata-table-feedback" role="status">
        {showCompareLoadingCopy ? (
          compareMetaLoaded ? <>Loading<span className="sr-only"> metadata</span>…</> : 'Loading metadata…'
        ) : compareMetaLoaded && compareCopiedPath && (
          <>Copied <span className="sr-only">{compareCopiedPath}</span></>
        )}
      </div>
      <div
        ref={keepRowsInert}
        aria-busy={compareMetaPending || undefined}
        className={`space-y-2 text-xs ${truncated ? 'min-h-10' : 'min-h-6'}`}
      >
        {compareMetaState === 'error' && compareMetaError && (
          <div role="alert" className="text-danger whitespace-pre-wrap max-h-28 overflow-auto">{compareMetaError}</div>
        )}
        {compareMetaLoaded && compareMatrix && (
          <>
            {truncated && (
              <div className="metadata-summary">
                First {compareColumns.length} of {(compareColumns.length + compareSelectionTruncatedCount).toLocaleString()} images
              </div>
            )}
            {compareMatrix.rows.length > 0 && (
              <div className="metadata-summary">
                <span>{compareMatrix.summary.differingRows} {compareMatrix.summary.differingRows === 1 ? 'row' : 'rows'}</span>
                {compareMatrix.summary.missingValues > 0 && (
                  <span>{compareMatrix.summary.missingValues} missing {compareMatrix.summary.missingValues === 1 ? 'value' : 'values'}</span>
                )}
              </div>
            )}
            {compareMatrix.rows.length > 0 ? (
              <div className="relative">
                <SkipMetadataValues />
                <CompareMatrixTable
                  matrix={compareMatrix}
                  open={open}
                  onCopyCompareValue={onCopyCompareValue}
                />
              </div>
            ) : <div className="text-muted">{emptyMessage}</div>}
          </>
        )}
      </div>
    </InspectorSection>
  )
}

export const CompareMetadataSection = React.memo(CompareMetadataSectionComponent)

CompareMetadataSection.displayName = 'CompareMetadataSection'
