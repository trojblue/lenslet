import FitImageButton from '../../shared/ui/FitImageButton'
import { ArrowLeft, ChevronLeft, ChevronRight, ChevronsLeftRight, Minus, Plus } from 'lucide-react'
import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useModalFocusTrap } from '../../shared/hooks/useModalFocusTrap'
import { getHorizontalNavigationDelta, hasShortcutModifier, isInputElement } from '../../lib/keyboard'
import { MAX_IMAGE_SCALE, MIN_IMAGE_SCALE, type ImageTransform } from '../../lib/imageTransform'
import { mediaErrorSummary } from '../../lib/mediaResourceState'
import type { BrowseItemPayload } from '../../lib/types'
import { useDelayedVisibility } from '../../shared/hooks/useDelayedVisibility'
import { LAZY_SURFACE_LOADING_COPY_DELAY_MS } from '../../shared/ui/lazySurface'
import { decodeImage } from '../media/useOriginalImage'
import { useCloseOnDoubleClick } from '../media/useCloseOnDoubleClick'
import MediaErrorOverlay from '../media/MediaErrorOverlay'
import MediaFilename from '../../shared/ui/MediaFilename'
import { compareFitLabel, compareImageLayers, compareLabels, compareZoomDetail } from './comparePresentation'
import { useCompareImage, type CompareSide } from './hooks/useCompareImage'
import { useComparePair } from './hooks/useComparePair'
import { MAX_COMPARE_SPLIT_PCT, MIN_COMPARE_SPLIT_PCT, useDividerDrag } from './hooks/useDividerDrag'
import { useCompareZoomPan } from './hooks/useCompareZoomPan'
import './compare.css'

interface CompareViewerProps {
  aItem: BrowseItemPayload | null
  bItem: BrowseItemPayload | null
  proxyHttpOriginals?: boolean
  index: number
  total: number
  canPrev: boolean
  canNext: boolean
  columnNotice?: ReactNode
  onNavigate: (delta: number) => void
  onClose: () => void
}

function CompareLayer({ item, proxy, register, side, name, label, transform, split, pending, columnRejected }: {
  item: BrowseItemPayload
  proxy: boolean
  register: (path: string, side: CompareSide | null) => void
  side?: CompareSide
  name: 'A' | 'B'
  label: string
  transform: ImageTransform
  split: number | null
  pending: boolean
  columnRejected: boolean
}) {
  const target = useCompareImage(item, proxy)
  useLayoutEffect(() => {
    register(item.path, target.side)
    return () => register(item.path, null)
  }, [item.path, register, target.side])
  const displayed = side?.resource ?? null
  const clipPath = split === null
    ? undefined
    : name === 'A' ? `inset(0 ${100 - split}% 0 0)` : `inset(0 0 0 ${split}%)`
  const failure = side?.unsupported ?? (side?.error && mediaErrorSummary(side.error))
  return (
    <>
      {side && <MediaFilename className="compare-label" path={item.path} label={label} side={name} />}
      <div className="compare-layer" style={{ clipPath }}>
        {compareImageLayers(displayed, target.full, target.preview).map((resource) => {
          const visible = displayed?.identity === resource.identity
          const fail = () => target.onError(resource)
          return (
            <img
              key={resource.identity}
              src={resource.url}
              alt={visible ? `Compare image ${name}: ${label}` : ''}
              data-compare-image={visible ? name.toLowerCase() : undefined}
              data-current-path={resource.path}
              data-resource-kind={resource.kind}
              className={visible ? 'compare-image' : 'compare-decode-candidate'}
              aria-hidden={!visible || undefined}
              draggable={false}
              onLoad={(event) => decodeImage(event.currentTarget, resource.url, (image) => target.onDecoded(resource, image), fail)}
              onError={fail}
              style={visible ? {
                width: displayed.size.width,
                height: displayed.size.height,
                transform: `translate(${transform.tx}px, ${transform.ty}px) scale(${transform.base * transform.scale})`,
              } : undefined}
            />
          )
        })}
      </div>
      {side && failure && !(columnRejected && side.error?.category === 'image_column_changed') && (
        <MediaErrorOverlay
          side={name}
          message={failure}
          preview={Boolean(displayed)}
          pending={pending}
          retrying={side.retrying}
          onRetry={side.retry}
        />
      )}
    </>
  )
}

export default function CompareViewer({
  aItem, bItem, proxyHttpOriginals = false, index, total, canPrev, canNext, columnNotice, onNavigate, onClose,
}: CompareViewerProps) {
  const overlayRef = useRef<HTMLDivElement>(null)
  const [split, setSplit] = useState(50)
  const { pair, targetKey, register, layers } = useComparePair(aItem, bItem, index, total)
  const pending = Boolean(targetKey && targetKey !== pair?.key)
  const imageA = pair?.a.resource?.size ?? null
  const imageB = pair?.b.resource?.size ?? null
  const hasImage = Boolean(imageA || imageB)
  const canCompare = Boolean(imageA && imageB)
  const labels = pair && compareLabels(pair.a.item.path, pair.b.item.path)
  const hasError = pair && [pair.a, pair.b].some((side) => side.error || side.unsupported)
  const loading = pending || Boolean(pair && [pair.a, pair.b].some((side) => (
    side.resource?.kind === 'thumbnail' && !side.error && !side.unsupported
  )))
  const showLoading = useDelayedVisibility(loading && !hasError, LAZY_SURFACE_LOADING_COPY_DELAY_MS)
  const {
    transform, dragging, containerRef, resetView, zoomBy, handleImageKey, shouldSuppressSurfaceClick,
    handlePointerDown, handlePointerMove, handlePointerUp, handlePointerCancel,
  } = useCompareZoomPan({
    pairKey: pair?.key ?? null,
    // Keep the surviving image usable and share its zoom anchor with a retry.
    imageA: imageA ?? imageB,
    imageB: imageB ?? imageA,
  })
  const canZoomOut = hasImage && transform.scale > MIN_IMAGE_SCALE
  const canZoomIn = hasImage && transform.scale < MAX_IMAGE_SCALE
  const zoomDetail = pair && hasImage ? compareZoomDetail(pair.a.resource, pair.b.resource, transform) : undefined
  const closeHandlers = useCloseOnDoubleClick(onClose, shouldSuppressSurfaceClick)
  const getStage = useCallback(() => containerRef.current, [containerRef])
  const dragDivider = useDividerDrag({ getStage, setSplitPct: setSplit })
  const handleDialogKeyDown = useModalFocusTrap(overlayRef, { onEscape: onClose })
  const handleKey = (event: KeyboardEvent<HTMLDivElement>) => {
    handleDialogKeyDown(event)
    if (event.defaultPrevented || event.nativeEvent.isComposing || hasShortcutModifier(event) || isInputElement(event.target)) return
    if (handleImageKey(event.nativeEvent)) return
    const delta = getHorizontalNavigationDelta(event)
    if (!delta || (delta === 1 ? !canNext : !canPrev)) return
    event.preventDefault()
    onNavigate(delta)
  }

  const reset = () => {
    setSplit(50)
    resetView()
  }
  return (
    <div
      ref={overlayRef}
      role="dialog"
      aria-modal="true"
      aria-label="Compare images"
      aria-busy={loading || pair?.a.retrying || pair?.b.retrying || undefined}
      data-compare-a-path={pair?.a.item.path}
      data-compare-b-path={pair?.b.item.path}
      data-compare-target-a-path={aItem?.path}
      data-compare-target-b-path={bItem?.path}
      data-compare-target-pair={targetKey}
      data-compare-presented-pair={pair?.key ?? ''}
      tabIndex={-1}
      className="compare-dialog toolbar-offset"
      onKeyDown={handleKey}
    >
      <div className="compare-header">
        <button className="btn btn-ghost" aria-label="Back to grid" onClick={onClose} title="Back to grid (Esc)" data-dismiss-overlay>
          <ArrowLeft size={18} /><span>Back</span>
        </button>
        <div className="compare-zoom" role="group" aria-label="Comparison zoom">
          <button className="btn btn-icon" onClick={() => canZoomOut && zoomBy(-1)}
            aria-disabled={!canZoomOut} aria-label="Zoom out" title="Zoom out (−)" aria-keyshortcuts="-">
            <Minus size={17} />
          </button>
          <FitImageButton
            className="viewer-fit"
            readout={hasImage ? compareFitLabel(transform.scale) : null}
            detail={zoomDetail}
            onFit={reset}
            label="Reset comparison"
            title={canCompare ? 'Fit both images and center the divider' : 'Fit image to window'}
          />
          <button className="btn btn-icon" onClick={() => canZoomIn && zoomBy(1)}
            aria-disabled={!canZoomIn} aria-label="Zoom in" title="Zoom in (+)" aria-keyshortcuts="Plus Shift+= =">
            <Plus size={17} />
          </button>
        </div>
        <div className="compare-navigation">
          {total > 2 && (
            <>
              <span aria-live="polite" aria-atomic="true">
                {pair && `${pair.index + 1}–${pair.index + 2} of ${pair.total}`}
              </span>
              <button className="btn btn-ghost" onClick={() => canPrev && onNavigate(-1)} aria-disabled={!canPrev}
                title="Previous pair (Left arrow or A)" aria-label="Previous pair">
                <ChevronLeft size={17} /><span>Previous</span>
              </button>
              <button className="btn btn-ghost" onClick={() => canNext && onNavigate(1)} aria-disabled={!canNext}
                title="Next pair (Right arrow or D)" aria-label="Next pair">
                <span>Next</span><ChevronRight size={17} />
              </button>
            </>
          )}
        </div>
      </div>
      {columnNotice}
      <div
        ref={containerRef}
        data-has-image={hasImage || undefined}
        className={`compare-stage ${hasImage && transform.scale > 1 ? dragging ? 'is-dragging' : 'can-pan' : ''}`}
        {...closeHandlers}
        onPointerDown={(event) => {
          if (hasImage && !(event.target as Element).closest('button, .compare-label, .media-error-overlay')) {
            const first = event.pointerType === 'touch' && !event.isPrimary ? dragDivider.takeContact() : null
            handlePointerDown(event, first)
          }
        }}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onLostPointerCapture={handlePointerCancel}
      >
        {layers.map((item) => {
          const left = pair?.a.item.path === item.path
          const name = left ? 'A' : 'B'
          const side = left ? pair.a : pair?.b.item.path === item.path ? pair.b : undefined
          return (
            <CompareLayer
              key={item.path}
              item={item}
              proxy={proxyHttpOriginals}
              register={register}
              side={side}
              name={name}
              label={labels?.[name] ?? ''}
              transform={left ? transform.a : transform.b}
              split={canCompare ? split : null}
              pending={pending}
              columnRejected={Boolean(columnNotice)}
            />
          )
        })}
        {loading && showLoading && (
          <div className="media-loading-status" role="status">Loading images…</div>
        )}
        {canCompare && (
          <div
            className="compare-divider-hit"
            style={{ left: `${split}%` }}
            onPointerDown={dragDivider.start}
            onDoubleClick={() => setSplit(50)}
          >
            <input
              type="range"
              min={MIN_COMPARE_SPLIT_PCT}
              max={MAX_COMPARE_SPLIT_PCT}
              value={Math.round(split)}
              aria-label="Comparison divider"
              aria-valuetext={`${Math.round(split)}% image A, ${100 - Math.round(split)}% image B`}
              onChange={(event) => setSplit(event.currentTarget.valueAsNumber)}
            />
            <div className="compare-divider-line" />
            <div className="compare-divider-handle"><ChevronsLeftRight size={16} /></div>
          </div>
        )}
      </div>
    </div>
  )
}
