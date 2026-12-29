import React from 'react'
import { EllipsisVertical, Search, Star } from 'lucide-react'
import { useDelayedVisibility } from '../../../shared/hooks/useDelayedVisibility'
import { CompactLabel, selectedLabelParts } from '../../../shared/ui/CompactLabel'
import { FilenameText } from '../../../shared/ui/FilenameText'
import { LAZY_SURFACE_LOADING_COPY_DELAY_MS } from '../../../shared/ui/lazySurface'
import type { ImageDimensions } from '../../../lib/fetcher'
import { finiteMetricValue } from '../../../lib/metrics'
import type { BrowseItemPayload, ContextMenuAnchor } from '../../../lib/types'
import { formatGalleryScore } from '../model/metricRail'
import { gridCellId, isGridCellPending, type GridTabStop } from '../model/gridFocus'
import ThumbCard from './ThumbCard'
import type { ThumbnailSize } from '../model/thumbnailSize'

export type CellActions = {
  onCellFocus: (path: string) => void
  onPointerDown: (path: string, event: React.PointerEvent<HTMLDivElement>) => void
  onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => void
  onPointerUp: (event: React.PointerEvent<HTMLDivElement>) => void
  onPointerCancel: (event: React.PointerEvent<HTMLDivElement>) => void
  onContextMenuItem?: (event: React.MouseEvent, path: string) => void
  onOpenItemActions: (path: string, anchor: ContextMenuAnchor) => void
  onOpenViewer: (path: string) => void
  onClearPreview: () => void
  onSchedulePreview: (path: string) => void
  onItemClick: (path: string, event: React.MouseEvent) => void
}

export type CaptionOrder = 'rating' | {
  key: string
  label: string
  name: React.ReactElement
  digits: number
} | undefined

// Match the sort picker. Even a short name can overflow beside a score,
// so fall back to the trailing run number as in FolderName.
export function metricCaptionName(label: string, fields?: readonly { label: string }[]) {
  const parts = fields && selectedLabelParts(label, fields)
  const number = fields && /\p{Nd}{1,8}$/u.exec(label.slice(0, parts?.end))
  const keep = parts ?? (number ? { start: number.index, end: label.length } : undefined)
  return (
    <bdi className="thumb-metric-name" data-number={number ? true : undefined}>
      {keep ? <CompactLabel text={label} parts={keep} /> : label}
    </bdi>
  )
}

type GalleryCellProps = {
  item: BrowseItemPayload
  label: string
  displayW: number
  displayH: number
  size: ThumbnailSize
  fit?: 'contain'
  adaptive: boolean
  selected: boolean
  menuOpen?: boolean
  selectionOrder: number | null
  recentUpdateKey: string | null
  tabStop?: GridTabStop
  pauseThumbnails: boolean
  demandThumbnail: boolean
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
  item, label, displayW, displayH, size, fit, adaptive, selected, menuOpen = false, selectionOrder, recentUpdateKey,
  tabStop, pauseThumbnails, demandThumbnail,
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
  const rating = item.star || null
  const metric = ratingOrder ? undefined : captionOrder
  const ratingId = rating || ratingOrder ? `rating-${cellId}` : undefined
  const metricId = metric ? `metric-${cellId}` : undefined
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
      aria-describedby={[metricId, ratingId].filter(Boolean).join(' ') || undefined}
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
          aria-expanded={menuOpen}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation()
            actions.current.onOpenItemActions(item.path, { trigger: event.currentTarget })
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
            size={size}
            fit={fit}
            paused={pauseThumbnails}
            demand={demandThumbnail}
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
              actions.current.onOpenViewer(item.path)
            }}
          >
            <span className="grid-item-preview-corner" aria-hidden>
              <Search size={13} />
            </span>
          </button>
        )}
      </div>
      <div className="thumb-caption" data-metric={metric ? true : undefined}>
        <span id={`name-${cellId}`} className="thumb-filename" title={item.path} aria-label={label}>
          <FilenameText name={label} highlight={highlight} keepQualifier={displayW >= 210} thumbnail />
        </span>{' '}
        {metric || rating ? (
          <span className={metric ? 'thumb-details thumb-metric' : 'thumb-details'} title={description}
            data-long-score={score.length > 15 || undefined}
          >
            {rating && <span className="thumb-rating" aria-hidden>{rating}<Star size={11} fill="currentColor" /></span>}
            {metric && (
              <span className="thumb-measurement" aria-hidden>
                {metric.name}
                <bdi className="thumb-score">{score}</bdi>
              </span>
            )}
            {dimensions}
          </span>
        ) : dimensions}
      </div>
      {metricId && <span id={metricId} hidden>{description}</span>}
      {ratingId && (
        <span id={ratingId} hidden>
          {rating ? `${rating} ${rating === 1 ? 'star' : 'stars'}` : 'Unrated'}
        </span>
      )}
    </div>
  )
})
