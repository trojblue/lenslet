import { useId } from 'react'
import type { ComparisonExportFailure } from '../hooks/useInspectorCompareExport'
import {
  EXPORT_COMPARISON_MIN_SELECTIONS_MESSAGE,
  MAX_EXPORT_COMPARISON_PATHS_V2,
  MAX_EXPORT_COMPARISON_PATHS_V2_GIF,
} from '../compareExportBoundary'

interface SelectionExportSectionProps {
  selectedCount: number
  compareExportLabelsText: string
  onCompareExportLabelsTextChange: (value: string) => void
  compareExportEmbedMetadata: boolean
  onCompareExportEmbedMetadataChange: (checked: boolean) => void
  compareExportReverseOrder: boolean
  onCompareExportReverseOrderChange: (checked: boolean) => void
  compareExportHighQualityGif: boolean
  onCompareExportHighQualityGifChange: (checked: boolean) => void
  compareExportBusy: boolean
  compareExportMode: 'png' | 'gif' | null
  onComparisonExport: (outputFormat: 'png' | 'gif') => void
  compareExportError: ComparisonExportFailure | null
}

export function buildGifExportTooltip(compareExportHighQualityGif: boolean): string {
  const seconds = compareExportHighQualityGif ? 2 : 1.5
  const pixels = compareExportHighQualityGif ? 1080 : 720
  return `${seconds} seconds per frame, up to ${pixels}\u00a0px and 8\u00a0MB`
}

export function selectionExportLimits(count: number) {
  const maxPng = MAX_EXPORT_COMPARISON_PATHS_V2
  const maxGif = MAX_EXPORT_COMPARISON_PATHS_V2_GIF
  const png = count >= 2 && count <= maxPng
  const gif = count >= 2 && count <= maxGif
  let message = ''
  if (count < 2) message = EXPORT_COMPARISON_MIN_SELECTIONS_MESSAGE
  else if (!gif) message = `Export up to ${maxPng} images as PNG or ${maxGif} as GIF.`
  else if (!png) message = `PNG supports up to ${maxPng} images.`
  return { png, gif, message }
}

export function SelectionExportSection({
  selectedCount,
  compareExportLabelsText,
  onCompareExportLabelsTextChange,
  compareExportEmbedMetadata,
  onCompareExportEmbedMetadataChange,
  compareExportReverseOrder,
  onCompareExportReverseOrderChange,
  compareExportHighQualityGif,
  onCompareExportHighQualityGifChange,
  compareExportBusy,
  compareExportMode,
  onComparisonExport,
  compareExportError,
}: SelectionExportSectionProps): JSX.Element {
  const statusId = useId()
  const gifHintId = useId()
  const limits = selectionExportLimits(selectedCount)
  if (!limits.png && !limits.gif) {
    return <p className="text-xs text-muted" role="status">{limits.message}</p>
  }
  const status = compareExportError?.message

  const exportButton = (format: 'png' | 'gif', label: string) => {
    if (!limits[format]) {
      return <span className="text-xs text-muted self-center" role="status">{limits.message}</span>
    }
    const active = compareExportMode === format
    const hintId = format === 'gif' ? gifHintId : undefined
    return (
      <button
        type="button"
        className="btn btn-sm"
        data-format={format}
        onClick={() => !compareExportBusy && onComparisonExport(format)}
        disabled={compareExportBusy && !active}
        aria-disabled={active || undefined}
        aria-busy={active || undefined}
        aria-describedby={compareExportError ? statusId : hintId}
      >
        {active ? 'Exporting…' : label}
      </button>
    )
  }

  return (
    <div className="selection-export" aria-busy={compareExportBusy}>
      <label className="block">
        <span className="ui-label">Export labels</span>
        <textarea
          className="ui-textarea inspector-input w-full scrollbar-thin"
          placeholder="One label per image"
          value={compareExportLabelsText}
          onChange={(e) => onCompareExportLabelsTextChange(e.target.value)}
          disabled={compareExportBusy}
          rows={2}
          aria-invalid={compareExportError?.field === 'labels' || undefined}
          aria-describedby={compareExportError?.field === 'labels' ? statusId : undefined}
          aria-label="Selection export labels"
        />
      </label>
      <div className="export-options">
        <label className="export-option">
          <input
            type="checkbox"
            checked={compareExportEmbedMetadata}
            onChange={(e) => onCompareExportEmbedMetadataChange(e.target.checked)}
            disabled={compareExportBusy}
            aria-invalid={compareExportError?.field === 'metadata' || undefined}
            aria-describedby={compareExportError?.field === 'metadata' ? statusId : undefined}
          />
          <span>Embed metadata</span>
        </label>
        <label className="export-option">
          <input
            type="checkbox"
            checked={compareExportReverseOrder}
            onChange={(e) => onCompareExportReverseOrderChange(e.target.checked)}
            disabled={compareExportBusy}
          />
          <span>Reverse order</span>
        </label>
        <label className="export-option export-quality">
          <input
            type="checkbox"
            checked={compareExportHighQualityGif}
            onChange={(e) => onCompareExportHighQualityGifChange(e.target.checked)}
            disabled={compareExportBusy}
            aria-describedby={gifHintId}
          />
          <span>Higher GIF quality</span>
        </label>
        <div
          className="export-status scrollbar-thin"
          tabIndex={status ? 0 : undefined}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' && event.key !== 'Tab') event.stopPropagation()
          }}
        >
          <span id={statusId} role="status" className={compareExportError ? 'text-danger' : undefined}>
            {status}
          </span>
          <span id={gifHintId} className="export-gif-hint" hidden={!!status}>
            {buildGifExportTooltip(compareExportHighQualityGif)}
          </span>
        </div>
      </div>
      <div className="export-buttons">
        {exportButton('png', 'Export PNG')}
        {exportButton('gif', 'Export GIF')}
      </div>
    </div>
  )
}
