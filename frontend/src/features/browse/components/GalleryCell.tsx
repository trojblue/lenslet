import React from 'react'
import { EllipsisVertical, Search, Star } from 'lucide-react'
import { useDelayedVisibility } from '../../../shared/hooks/useDelayedVisibility'
import { FilenameText } from '../../../shared/ui/FilenameText'
import { LAZY_SURFACE_LOADING_COPY_DELAY_MS } from '../../../shared/ui/lazySurface'
import type { ImageDimensions } from '../../../lib/fetcher'
import { finiteMetricValue } from '../../../lib/metrics'
import type { BrowseItemPayload } from '../../../lib/types'
import { formatGalleryScore } from '../model/metricRail'
import type { ThumbnailPriority } from '../model/virtualGridPrefetch'
import { gridCellId, isGridCellPending, type GridTabStop } from '../model/gridFocus'
import ThumbCard from './ThumbCard'

// Tabular digits let the caption reserve a complete number without measuring
// hundreds of thumbnails on every resize. Include ≈, signs and exponents.
function scoreLength(text: string) {
  if (text.length <= 6) return 'brief'
  if (text.length <= 9) return 'short'
  if (text.length <= 15) return 'medium'
  return 'long'
}

export type CellActions = {
  onCellFocus: (path: string) => void
  onPointerDown: (path: string, event: React.PointerEvent<HTMLDivElement>) => void
  onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => void
  onPointerUp: (event: React.PointerEvent<HTMLDivElement>) => void
  onPointerCancel: (event: React.PointerEvent<HTMLDivElement>) => void
  onContextMenuItem?: (event: React.MouseEvent, path: string) => void
  onOpenItemActions: (path: string, anchor: { x: number; y: number }) => void
  onOpenViewer: (path: string) => void
  onClearPreview: () => void
  onSchedulePreview: (path: string) => void
  onItemClick: (path: string, event: React.MouseEvent) => void
}

export type CaptionOrder = 'rating' | { key: string; label: string; digits: number } | undefined

type GalleryCellProps = {
  item: BrowseItemPayload
  label: string
  displayW: number
  displayH: number
  fit?: 'contain'
  adaptive: boolean
  selected: boolean
  selectionOrder: number | null
  recentUpdateKey: string | null
  tabStop?: GridTabStop
  pauseThumbnails: boolean
  priority?: ThumbnailPriority
  highlight?: string
  multiSelectMode: boolean
  captionOrder: CaptionOrder
  showMagnifier: boolean
  actions: React.MutableRefObject<CellActions>
}

// Only the focused, visible cell starts a timer. Keep the live region outside
// the busy thumbnail so that its status can be announced before decoding.
function PendingPhoto({ id }: { id: string }) {
  const show = useDelayedVisibility(true, LAZY_SURFACE_LOADING_COPY_DELAY_MS)
  return <span id={id} className="thumbnail-progress" role="status">{show && 'Loading…'}</span>
}

export default React.memo(function GalleryCell({
  item, label, displayW, displayH, fit, adaptive, selected, selectionOrder, recentUpdateKey,
  tabStop, pauseThumbnails, priority,
  highlight, multiSelectMode, captionOrder, showMagnifier, actions,
}: GalleryCellProps) {
  const cellId = gridCellId(item.path)
  const tabIndex = tabStop ? 0 : -1
  const [waiting, setWaiting] = React.useState(false)
  const progressId = waiting && tabStop && !pauseThumbnails ? `loading-${cellId}` : undefined
  const [measured, setMeasured] = React.useState<ImageDimensions>()
  const onReveal = React.useCallback((size?: ImageDimensions) => {
    setMeasured(size?.width === item.width && size?.height === item.height ? undefined : size)
    setWaiting(false)
    tabStop?.onReveal()
  }, [item.width, item.height, tabStop])
  const { width, height } = measured ?? item
  const dimensions = width > 0 && height > 0 && (
    <span id={`dimensions-${cellId}`} className="thumb-dimensions">{width} × {height}</span>
  )
  const labelIds = `status-${cellId} name-${cellId}${dimensions ? ` dimensions-${cellId}` : ''}`
  const ratingOrder = captionOrder === 'rating'
  const rating = ratingOrder ? item.star : null
  const metric = ratingOrder ? undefined : captionOrder
  const value = metric ? finiteMetricValue(item.metrics?.[metric.key]) : null
  const score = metric && value !== null ? formatGalleryScore(value, metric.digits) : '—'
  const description = metric ? `${metric.label} ${value ?? 'missing'}` : undefined
  const itemContainerClass = adaptive
    ? 'relative group shrink-0'
    : 'relative aspect-[4/3] group'

  return (
    <div
      id={cellId}
      ref={tabStop?.ref}
      className="gallery-cell relative min-w-0"
      role="gridcell"
      aria-labelledby={progressId ? `${progressId} ${labelIds}` : labelIds}
      aria-describedby={ratingOrder ? `rating-${cellId}` : metric ? `metric-${cellId}` : undefined}
      aria-disabled={progressId ? true : undefined}
      aria-keyshortcuts={progressId ? undefined : 'Enter Space Shift+F10'}
      data-adaptive-fit={fit}
      aria-selected={selected}
      tabIndex={tabIndex}
      onFocus={(event) => {
        actions.current.onCellFocus(item.path)
        if (isGridCellPending(event.currentTarget)) setWaiting(true)
      }}
      onBlur={waiting ? () => setWaiting(false) : undefined}
      style={adaptive ? { width: displayW } : undefined}
      onClick={(event) => {
        if (isGridCellPending(event.currentTarget)) {
          event.currentTarget.focus({ preventScroll: true })
          return
        }
        actions.current.onItemClick(item.path, event)
      }}
      onDoubleClick={(event) => {
        if (multiSelectMode || isGridCellPending(event.currentTarget) || (event.target as Element).closest('button')) return
        actions.current.onOpenViewer(item.path)
      }}
      onPointerDown={(event) => {
        if (!isGridCellPending(event.currentTarget)) actions.current.onPointerDown(item.path, event)
      }}
      onPointerMove={(event) => actions.current.onPointerMove(event)}
      onPointerUp={(event) => actions.current.onPointerUp(event)}
      onPointerCancel={(event) => actions.current.onPointerCancel(event)}
      onContextMenu={(event) => {
        event.preventDefault()
        event.stopPropagation()
        if (isGridCellPending(event.currentTarget)) return
        actions.current.onContextMenuItem?.(event, item.path)
      }}
    >
      <div
        className={`gallery-media ${itemContainerClass}`}
        style={adaptive ? { height: displayH } : undefined}
        onMouseLeave={() => actions.current.onClearPreview()}
      >
        <button
          type="button"
          className="grid-item-action-btn touch-manipulation"
          data-grid-action="1"
          tabIndex={tabIndex}
          aria-label={`Open actions for ${label}`}
          aria-haspopup="menu"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation()
            const rect = event.currentTarget.getBoundingClientRect()
            actions.current.onOpenItemActions(item.path, { x: rect.right - 4, y: rect.bottom - 4 })
          }}
        >
          <EllipsisVertical size={14} aria-hidden />
        </button>
        <div className="cell-content absolute inset-0">
          <ThumbCard
            cellId={cellId}
            path={item.path}
            name={label}
            selected={selected}
            highlighted={recentUpdateKey != null}
            highlightKey={recentUpdateKey}
            selectionOrder={selectionOrder}
            tabIndex={tabIndex}
            onReveal={onReveal}
            displayW={displayW}
            displayH={displayH}
            fit={fit}
            paused={pauseThumbnails}
            priority={priority}
          />
          {progressId && <PendingPhoto id={progressId} />}
        </div>
        {showMagnifier && (
          <button
            type="button"
            className="grid-item-preview-hotspot touch-manipulation"
            tabIndex={tabIndex}
            aria-label={`Open ${label} in viewer`}
            onMouseMove={() => actions.current.onSchedulePreview(item.path)}
            onMouseLeave={() => actions.current.onClearPreview()}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation()
              actions.current.onClearPreview()
              actions.current.onOpenViewer(item.path)
            }}
          >
            <span className="grid-item-preview-corner" aria-hidden>
              <Search size={11} />
            </span>
          </button>
        )}
      </div>
      <div className="thumb-caption" data-metric={metric ? true : undefined}>
        <span id={`name-${cellId}`} className="thumb-filename" title={item.path} aria-label={label}>
          <FilenameText name={label} highlight={highlight} keepQualifier={displayW >= 210} thumbnail />
        </span>{' '}
        {metric ? (
          <span className="thumb-details thumb-metric" title={description}
            data-length={scoreLength(score)}
          >
            <bdi className="thumb-score" aria-hidden>{score}</bdi>
            <bdi className="thumb-metric-name" aria-hidden>{metric.label}</bdi>
            {dimensions}
          </span>
        ) : rating ? (
          <span className="thumb-details">
            {dimensions}
            <span className="thumb-rating" aria-hidden>{rating}<Star size={11} fill="currentColor" /></span>
          </span>
        ) : dimensions}
      </div>
      {metric && <span id={`metric-${cellId}`} hidden>{description}</span>}
      {ratingOrder && (
        <span id={`rating-${cellId}`} hidden>
          {rating ? `${rating} ${rating === 1 ? 'star' : 'stars'}` : 'Unrated'}
        </span>
      )}
    </div>
  )
})
