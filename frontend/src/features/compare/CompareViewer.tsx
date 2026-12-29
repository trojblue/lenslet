import { MediaNavigation, MediaZoom } from '../../shared/ui/MediaControls'
import FitImageButton from '../../shared/ui/FitImageButton'
import { ChevronsLeftRight } from 'lucide-react'
import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useModalFocusTrap } from '../../shared/hooks/useModalFocusTrap'
import { getHorizontalNavigationDelta, shouldHandleViewerNavigationKey } from '../../lib/keyboard'
import { imageTransformStyle, MIN_IMAGE_SCALE, type ImageTransform } from '../../lib/imageTransform'
import { mediaErrorSummary } from '../../lib/mediaResourceState'
import type { BrowseItemPayload } from '../../lib/types'
import { useDelayedVisibility } from '../../shared/hooks/useDelayedVisibility'
import { LAZY_SURFACE_LOADING_COPY_DELAY_MS } from '../../shared/ui/lazySurface'
import { decodeImage } from '../media/useDisplayImage'
import { useCloseOnDoubleClick } from '../media/useCloseOnDoubleClick'
import MediaErrorOverlay from '../media/MediaErrorOverlay'
import MediaFilename from '../../shared/ui/MediaFilename'
import { compareFitLabel, compareImageLayers, compareLabels, compareZoomDetail } from './comparePresentation'
import { useCompareImage, type CompareSide } from './hooks/useCompareImage'
import { useComparePair } from './hooks/useComparePair'
import { useComparePreview } from './hooks/useComparePreview'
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
      <div className="compare-layer" style={{ clipPath }} aria-hidden={split === (name === 'A' ? 0 : 100) || undefined}>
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
                transform: imageTransformStyle(transform),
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
  const fullA = pair?.a.resource?.kind === 'full'
  const fullB = pair?.b.resource?.kind === 'full'
  const hasImage = Boolean(imageA || imageB)
  const canCompare = Boolean(imageA && imageB)
  const labels = pair && compareLabels(pair.a.item.path, pair.b.item.path)
  const hasError = pair && [pair.a, pair.b].some((side) => side.error || side.unsupported)
  const loading = pending || Boolean(pair && [pair.a, pair.b].some((side) => (
    side.resource?.kind === 'thumbnail' && !side.error && !side.unsupported
  )))
  const showLoading = useDelayedVisibility(loading && !hasError, LAZY_SURFACE_LOADING_COPY_DELAY_MS)
  const {
    transform, maxScale, dragging, heldAt, containerRef, resetView, zoomBy, toggleActualSize, handleImageKey, shouldSuppressSurfaceClick,
    handlePointerDown, handlePointerMove, handlePointerUp, handlePointerCancel,
  } = useCompareZoomPan({
    pairKey: pair?.key ?? null,
    // Keep the surviving image usable and share its zoom anchor with a retry.
    imageA: imageA ?? imageB,
    imageB: imageB ?? imageA,
    fullA,
    fullB,
  })
  const canZoomOut = hasImage && transform.scale > MIN_IMAGE_SCALE
  const canZoomIn = hasImage && transform.scale < maxScale
  // Prefer the most reduced original so both sides reach at least 1:1.
  // Keep a chosen side fixed through resizes and preview upgrades.
  const preferB = fullB && (!fullA || transform.b.base < transform.a.base)
  const actualSide = transform.actualSide ?? (preferB ? 'b' : fullA ? 'a' : null)
  const sameFit = fullA && fullB && transform.a.base === transform.b.base
  const toggleSize = () => { if (actualSide) toggleActualSize(actualSide) }
  const zoomDetail = pair && hasImage ? compareZoomDetail(pair.a.resource, pair.b.resource, transform) : undefined
  const closeHandlers = useCloseOnDoubleClick(onClose, shouldSuppressSurfaceClick)
  const getStage = useCallback(() => containerRef.current, [containerRef])
  const dragDivider = useDividerDrag({ getStage, setSplitPct: setSplit })
  const preview = useComparePreview(canCompare && !hasError && pair ? pair.key : null, heldAt, split)
  const visibleSplit = preview.side === 'A' ? 100 : preview.side === 'B' ? 0 : split
  const handleDialogKeyDown = useModalFocusTrap(overlayRef, { onEscape: onClose })
  const handleKey = (event: KeyboardEvent<HTMLDivElement>) => {
    handleDialogKeyDown(event)
    if (event.defaultPrevented || event.nativeEvent.isComposing) return
    if (preview.handleKey(event.nativeEvent)) return
    if (handleImageKey(event.nativeEvent, toggleSize)) return
    if (!shouldHandleViewerNavigationKey(event)) return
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
      aria-keyshortcuts={canCompare && !hasError ? '1 2' : undefined}
      data-compare-preview={preview.side}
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
        <div className="compare-heading">
          <MediaNavigation
            backLabel="Back to grid"
            onBack={onClose}
            step={total > 2 ? 'pair' : null}
            previous={canPrev ? () => onNavigate(-1) : undefined}
            next={canNext ? () => onNavigate(1) : undefined}
          />
          <div className="media-name-slot">
            {pair && labels && <MediaFilename className="compare-label" path={pair.a.item.path} label={labels.A} side="A" />}
          </div>
        </div>
        <div className="compare-zoom" role="group" aria-label="Comparison zoom">
          <MediaZoom
            steps={{
              zoomOut: canZoomOut ? () => zoomBy(-1) : undefined,
              zoomIn: canZoomIn ? () => zoomBy(1) : undefined,
            }}
            actual={Boolean(transform.actualSide)}
            toggleActualSize={actualSide ? toggleSize : undefined}
            side={actualSide && !sameFit ? actualSide.toUpperCase() : undefined}
          >
            <FitImageButton
              readout={hasImage ? compareFitLabel(transform.scale) : null}
              detail={zoomDetail}
              onFit={reset}
              label="Reset comparison"
              title={canCompare ? 'Fit both images and center the divider' : 'Fit image to window'}
            />
          </MediaZoom>
        </div>
        <div className="compare-heading">
          <div className="media-name-slot">
            {pair && labels && <MediaFilename className="compare-label" path={pair.b.item.path} label={labels.B} side="B" />}
          </div>
          {total > 2 && (
            <span className="compare-count" aria-live="polite" aria-atomic="true">
              {pair && `${pair.index + 1}–${pair.index + 2} of ${pair.total}`}
            </span>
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
          if (hasImage && !(event.target as Element).closest('button, .media-error-overlay')) {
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
              split={canCompare ? visibleSplit : null}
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
            title="Drag to compare. Hold 1 for A or 2 for B."
            style={{ left: `${split}%` }}
            onPointerDown={dragDivider.start}
            onDoubleClick={() => setSplit(50)}
          >
            <input
              type="range"
              data-image-slider
              min={MIN_COMPARE_SPLIT_PCT}
              max={MAX_COMPARE_SPLIT_PCT}
              value={Math.round(split)}
              aria-label="Comparison divider"
              aria-valuetext={preview.side ? `Showing only image ${preview.side}` :
                `${Math.round(split)}% image A, ${100 - Math.round(split)}% image B`}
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
