import React from 'react'
import type { JsonRenderNode, MetadataPathSegment } from '../model/metadataCompare'
import type { InspectorWidgetId } from '../model/inspectorWidgetOrder'
import { JsonRenderCode } from './JsonRenderCode'
import { FileInfoToggle } from './FileInfoToggle'
import { InspectorSection } from './InspectorSection'
import { SkipMetadataValues } from './SkipMetadataValues'

interface MetadataSectionProps {
  open: boolean
  onToggle: () => void
  metadataLoading: boolean
  metadataActionLabel: string
  metadataActionAriaLabel: string
  onMetadataAction: () => void
  metadataActionDisabled: boolean
  hasPilInfo: boolean
  showPilInfo: boolean
  onToggleShowPilInfo: () => void
  metaValueCopiedPath: string | null
  metaHeightClass: string
  metaLoaded: boolean
  metaDisplayNode: JsonRenderNode | null
  metaContent: string
  metaError: string | null
  onMetaPathCopy: (path: MetadataPathSegment[]) => void
  sortableId?: InspectorWidgetId
  sortableEnabled?: boolean
}

function MetadataSectionComponent({
  open,
  onToggle,
  metadataLoading,
  metadataActionLabel,
  metadataActionAriaLabel,
  onMetadataAction,
  metadataActionDisabled,
  hasPilInfo,
  showPilInfo,
  onToggleShowPilInfo,
  metaValueCopiedPath,
  metaHeightClass,
  metaLoaded,
  metaDisplayNode,
  metaContent,
  metaError,
  onMetaPathCopy,
  sortableId,
  sortableEnabled = false,
}: MetadataSectionProps): JSX.Element {
  const empty = metaLoaded && !hasPilInfo && !metaDisplayNode
  const fileInfoOnly = metaLoaded && hasPilInfo && metaDisplayNode?.kind === 'object'
    && metaDisplayNode.entries.every(({ key }) => key === 'pil_info')
  const expanded = fileInfoOnly ? showPilInfo : open
  const codeRef = React.useRef<HTMLPreElement | null>(null)
  const scrollBeforeFileInfo = React.useRef(0)
  const scrollRequested = React.useRef(false)
  const toggleFileInfo = () => {
    if (fileInfoOnly) {
      // Closing file info must not close embedded metadata on the next image.
      onToggleShowPilInfo()
      return
    }
    if (!open) {
      onToggle()
      if (showPilInfo) return
    }
    if (!showPilInfo) scrollBeforeFileInfo.current = codeRef.current?.scrollTop ?? 0
    scrollRequested.current = true
    onToggleShowPilInfo()
  }
  const positionCode = React.useCallback((block: HTMLPreElement | null) => {
    codeRef.current = block
    if (!block || !scrollRequested.current) return
    scrollRequested.current = false
    const key = block.querySelector('[data-file-info-key]')
    if (showPilInfo && key) {
      block.scrollTop += key.getBoundingClientRect().top - block.getBoundingClientRect().top - 8
    } else {
      block.scrollTop = scrollBeforeFileInfo.current
    }
  }, [showPilInfo])

  const metadataActions = (
    <div className="metadata-actions">
      {metaLoaded && hasPilInfo && (
        <FileInfoToggle shown={expanded && showPilInfo} onToggle={toggleFileInfo} disabled={metadataLoading} />
      )}
      <button
        type="button"
        className="btn btn-sm btn-ghost metadata-action"
        onClick={metadataLoading ? undefined : () => {
          if (!metaLoaded && !open) onToggle()
          onMetadataAction()
        }}
        disabled={metadataActionDisabled}
        aria-disabled={metadataLoading || undefined}
        aria-busy={metadataLoading || undefined}
        aria-label={metadataActionAriaLabel}
      >
        {metadataActionLabel}
      </button>
      <span className="sr-only" role="status">{metadataActionLabel === 'Copied' && 'Metadata copied'}</span>
    </div>
  )

  return (
    <InspectorSection
      title="Metadata"
      open={expanded}
      onToggle={fileInfoOnly ? toggleFileInfo : onToggle}
      sortableId={sortableId}
      sortableEnabled={sortableEnabled}
      empty={empty ? { text: metaContent } : undefined}
      actions={metadataActions}
    >
      <div className="relative">
        {metaLoaded && metaDisplayNode && <SkipMetadataValues />}
        <div role="status" className="ui-json-key-toast">
          {metaValueCopiedPath && (
            <>Copied <span className="sr-only">{metaValueCopiedPath}</span></>
          )}
        </div>
        {metaLoaded && metaDisplayNode ? (
          <pre
            ref={positionCode}
            tabIndex={0}
            role="region"
            aria-label="Image metadata"
            className={`ui-code-block ui-code-block-resizable ${metaHeightClass} overflow-auto whitespace-pre-wrap`}
          >
            <JsonRenderCode node={metaDisplayNode} onPathClick={onMetaPathCopy} />
          </pre>
        ) : (
          <div
            role={metaError ? 'alert' : 'status'}
            className={`metadata-message ${metaHeightClass} ${metaError ? 'text-danger' : 'text-muted'}`}
          >
            {metaContent}
          </div>
        )}
      </div>
    </InspectorSection>
  )
}

export const MetadataSection = React.memo(MetadataSectionComponent)

MetadataSection.displayName = 'MetadataSection'
