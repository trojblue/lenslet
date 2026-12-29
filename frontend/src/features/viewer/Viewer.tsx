import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { imageTransformStyle, viewerZoom, type ViewerZoom } from '../../lib/imageTransform'
import { galleryPathLabel } from '../../lib/imageLabels'
import { decodeImage, useDisplayImage, type DisplayImageSource } from '../media/useDisplayImage'
import { useCloseOnDoubleClick } from '../media/useCloseOnDoubleClick'
import MediaErrorOverlay from '../media/MediaErrorOverlay'
import MediaFilename from '../../shared/ui/MediaFilename'
import { focusToolbarControl } from '../../shared/ui/toolbar/useToolbarFocus'
import {
  getHorizontalNavigationDelta,
  hasActiveShortcutPopup,
  hasShortcutModifier,
  isImageSlider,
  isInputElement,
  isKeyboardRegionTarget,
  isRatingShortcutTarget,
  ratingShortcutValue,
  shouldHandleViewerNavigationKey,
} from '../../lib/keyboard'
import { useZoomPan } from '../../shared/hooks/useZoomPan'
import type { PreviewSize } from '../../lib/previewSize'
import { directOriginalImageUrl, originalMediaUnsupportedReason } from '../media/originalImageResource'
import { mediaErrorSummary, type MediaResourceError } from '../../lib/mediaResourceState'
import type { BrowseItemPayload, ContextMenuAnchor, StarRating, ViewerPosition } from '../../lib/types'

const VIEWER_LOADER_DELAY_MS = 150

// Treat a held arrow as one continuous wait. Keep any visible status
// through release, but give each independent step its own delay.
function useViewerLoader(pending: boolean, key: string, holding: boolean): boolean {
  const [visible, setVisible] = useState(false)
  const wasHolding = useRef(false)
  const target = holding ? null : key
  useLayoutEffect(() => {
    if (!pending || (target !== null && !wasHolding.current)) setVisible(false)
    wasHolding.current = pending && target === null
    if (!pending) return
    const timer = window.setTimeout(() => setVisible(true), VIEWER_LOADER_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [pending, target])
  return pending && visible
}

type ViewerRequest = DisplayImageSource & { key: string }

// A failed image settles the requested identity with no displayed pixels.
export type ViewerStatus = { identity: string; preview?: boolean }

type ViewerPresentation = {
  request: ViewerRequest
  error: MediaResourceError | null
}

export function getViewerImagePresentation(
  resourceKey: string | null | undefined,
  presentedKey: string | null | undefined,
): { isPresented: boolean; opacity: number } {
  const isPresented = Boolean(resourceKey && resourceKey === presentedKey)
  return {
    isPresented,
    opacity: isPresented ? 1 : 0,
  }
}

export function viewerImageLayers(
  requested: ViewerRequest,
  presented: ViewerPresentation | null,
  deferRead = false,
) {
  const displayed = presented && !presented.error && !presented.request.unsupported ? presented.request : null
  if (!displayed && presented?.request.key === requested.key) return { displayed, layers: [] }
  if (deferRead && displayed) return { displayed, layers: [displayed] }
  const layers = displayed && displayed.key !== requested.key ? [displayed, requested] : [requested]
  return { displayed, layers }
}

// Each mounted layer owns its URL until the actual decoded node is retired.
// Returning to the displayed path during a fetch simply removes the candidate.
function ViewerImage({
  request, label, active, presentedKey, transform, onSettled,
}: {
  request: ViewerRequest
  label: string
  active: boolean
  presentedKey?: string
  transform: string
  onSettled?: (image: HTMLImageElement | null, error: MediaResourceError | null) => void
}) {
  const { path, unsupported } = request
  const { url, error, onError } = useDisplayImage(request)
  const [decoded, setDecoded] = useState<HTMLImageElement | null>(null)
  const { isPresented, opacity } = getViewerImagePresentation(request.key, presentedKey)

  useLayoutEffect(() => {
    if (!onSettled) return
    if (error || unsupported) onSettled(null, error)
    else if (decoded?.isConnected && (decoded.currentSrc || decoded.src) === url) {
      onSettled(decoded, null)
    }
  }, [decoded, error, onSettled, unsupported, url])

  if (!url || error) return null
  return (
    <img
      src={url}
      alt={`Image viewer: ${label}`}
      data-viewer-image={!isPresented ? 'candidate' : request.preview ? 'preview' : 'full'}
      data-current-path={path}
      data-viewer-image-current={active}
      aria-hidden={!isPresented || undefined}
      className={`${isPresented ? '' : 'absolute left-0 top-0 invisible pointer-events-none'} max-w-none max-h-none object-contain will-change-transform select-none`}
      draggable={false}
      onDragStart={(event) => event.preventDefault()}
      onLoad={(event) => decodeImage(event.currentTarget, url, setDecoded, () => onError(url))}
      onError={() => onError(url)}
      style={{
        transform: isPresented ? transform : undefined,
        transformOrigin: '0 0',
        opacity,
      }}
    />
  )
}

interface ViewerProps {
  identity: string
  path: string
  item?: BrowseItemPayload | null
  proxyHttpOriginals?: boolean
  preview?: PreviewSize
  onClose: () => void
  onNavigate: (delta: number, deferRead?: boolean) => string | undefined
  heldTarget?: ViewerPosition
  paging?: 'pending' | 'earlierError' | 'laterError' | 'changed' | null
  canPrev?: boolean
  canNext?: boolean
  onZoomChange: (zoom: ViewerZoom | null) => void
  waitForPresentation: boolean
  requestedZoomPercent?: number | 'fit' | null
  onPresented: (status: ViewerStatus) => void
  onRate?: (value: StarRating) => void
  onRatingSkipped: () => void
  ratingNoticeVisible: boolean
  onGoToPosition?: () => void
  onImageActions?: (anchor: ContextMenuAnchor) => void
  blocked: boolean
  columnRejected?: boolean
  columnNotice?: ReactNode
  nameSlot: HTMLElement | null
  onZoomRequestConsumed?: () => void
}

export default function Viewer({
  identity,
  path,
  item = null,
  proxyHttpOriginals = false,
  preview,
  onClose,
  onNavigate,
  heldTarget,
  paging,
  canPrev = false,
  canNext = false,
  onZoomChange,
  waitForPresentation,
  onPresented,
  onRate,
  onRatingSkipped,
  ratingNoticeVisible,
  onGoToPosition,
  onImageActions,
  blocked,
  columnRejected,
  columnNotice,
  nameSlot,
  requestedZoomPercent,
  onZoomRequestConsumed,
}: ViewerProps) {
  const {
    scale,
    tx,
    ty,
    base,
    dragging,
    containerRef,
    imgRef,
    prepareImagePromotion,
    actual = false,
    resetView,
    zoomToPercent,
    handleImageKey,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
    shouldSuppressSurfaceClick,
  } = useZoomPan()
  const [retry, setRetry] = useState<{ source: string; attempt: number } | null>(null)
  const [presented, setPresented] = useState<ViewerPresentation | null>(null)
  const keyboardMove = useRef<{ from: HTMLElement; path: string; paging: boolean; delta: -1 | 1 } | null>(null)
  // A cold link can start /file before the folder reveals a direct URL.
  // Keep the first transfer until it fails or another image takes its place.
  const compressedPreviews = !!preview
  const [openingProxy, setOpeningProxy] = useState(() => !item && !compressedPreviews ? identity : null)
  const directUrl = compressedPreviews ? null : directOriginalImageUrl(item, proxyHttpOriginals)
  const direct = openingProxy === identity ? null : directUrl
  const unsupported = originalMediaUnsupportedReason(item)
  const source = [identity, compressedPreviews, direct, unsupported].join('\u0000')
  const attempt = retry?.source === source ? retry.attempt : 0
  const key = `${source}\u0000${attempt}`
  // Only a proxy failure offers Retry. Skip the failed direct URL unless
  // the source changes, for example when a signed URL is renewed.
  const request = { key, path, direct: attempt ? null : direct, unsupported, preview }
  const waitingForImage = presented?.request.key !== key
  const pending = waitingForImage || paging === 'pending'
  const { displayed, layers } = viewerImageLayers(request, presented, heldTarget !== undefined)
  const loadError = presented?.error
  const failure = loadError
    ? mediaErrorSummary(loadError, !!presented?.request.preview)
    : presented?.request.unsupported
  const showLoader = useViewerLoader(pending, key, heldTarget !== undefined)
  const viewerLoadingState = pending
    ? showLoader ? 'loading' : 'pending'
    : unsupported ? 'unsupported' : loadError ? 'error' : 'ready'
  const closeHandlers = useCloseOnDoubleClick(onClose, shouldSuppressSurfaceClick)

  const settle = (image: HTMLImageElement | null, error: MediaResourceError | null) => {
    if (image && !prepareImagePromotion(image, displayed?.path === path)) return
    if (openingProxy && (openingProxy !== identity || compressedPreviews || !image)) {
      setOpeningProxy(null)
      if (error && openingProxy === identity && directUrl) return
    }
    imgRef.current = image
    setPresented({ request, error })
    onPresented({ identity, preview: image ? compressedPreviews : undefined })
  }

  // A closed tool keeps its opener focused and protected from rating keys.
  // Hand focus back to navigation only when the requested photo is ready.
  useLayoutEffect(() => {
    const move = keyboardMove.current
    if (!move) return
    const cancel = () => { keyboardMove.current = null }
    // At a page boundary the next path is unknown until the request
    // succeeds. A cancelled or failed step must leave the tool focused.
    if (move.paging && paging !== 'pending') {
      if (paging || move.path === path) return cancel()
      move.path = path
      move.paging = false
    }
    if (move.path !== path || move.from !== document.activeElement
      || blocked || columnRejected || hasActiveShortcutPopup()) {
      return cancel()
    }
    if (!pending) {
      cancel()
      if (displayed) focusToolbarControl(move.delta > 0 ? 'next-image' : 'previous-image')
      return
    }
    const events = new AbortController()
    const options = { capture: true, signal: events.signal }
    window.addEventListener('blur', cancel, options)
    window.addEventListener('popstate', cancel, options)
    window.addEventListener('pointerdown', cancel, options)
    window.addEventListener('click', cancel, options)
    window.addEventListener('wheel', cancel, { ...options, passive: true })
    return () => events.abort()
  }, [blocked, columnRejected, displayed, paging, path, pending])

  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A shortcut can toggle a docked panel without moving focus.
      if (hasShortcutModifier(e)) keyboardMove.current = null
      if (e.defaultPrevented || e.isComposing || blocked) return
      const fromRating = e.target instanceof HTMLElement && !!e.target.closest('[data-image-rating]')
      const goToPosition = onGoToPosition && !hasShortcutModifier(e) && !e.shiftKey
        && e.key.toLowerCase() === 'g' && !isInputElement(e.target)
      // Focus hasn't moved from the tool yet. A digit after an accepted
      // step needs the same skipped-rating feedback as a step from the image.
      const rating = ratingShortcutValue(e)
      const ratingDuringMove = rating !== undefined && pending && keyboardMove.current?.from === e.target
      if (!ratingDuringMove && isKeyboardRegionTarget(e.target)) {
        // Rating and sorting are followed by a step through the photos.
        // Keep digit keys and editor navigation inside the panel.
        if (!fromRating && !(e.target instanceof HTMLElement && e.target.closest('[data-viewer-step]'))) return
        if (!goToPosition && e.key !== 'Escape' && !shouldHandleViewerNavigationKey(e)) return
      }
      if (hasActiveShortcutPopup()) return
      if (goToPosition) {
        e.preventDefault()
        if (!pending && !e.repeat) onGoToPosition()
        return
      }
      if (rating !== undefined && onRate && (ratingDuringMove || isRatingShortcutTarget(e.target))) {
        e.preventDefault()
        if (e.repeat) return
        if (!pending && displayed?.path === path) onRate(rating)
        else onRatingSkipped()
        return
      }
      const onSlider = isImageSlider(e.target)
      if (e.key === 'Escape' && (onSlider || !isInputElement(e.target))) {
        e.preventDefault()
        onClose()
        return
      }
      // A zoom request can precede the first decode. Keep it with that image.
      if (onSlider && !displayed && pending) return
      if (handleImageKey(e)) {
        keyboardMove.current = null
        return
      }
      if (!shouldHandleViewerNavigationKey(e)) return
      const delta = getHorizontalNavigationDelta(e)
      if (!delta || !(delta > 0 ? canNext : canPrev)) return
      e.preventDefault()
      // The Inspector disables the previous photo's controls during
      // promotion. Move off the star before the browser drops focus.
      if (fromRating) focusToolbarControl(delta > 0 ? 'next-image' : 'previous-image')
      // Follow every step while the browser keeps up. Once auto-repeat
      // overtakes a decode, let key release request the latest position.
      const next = onNavigate(delta, e.repeat && waitingForImage && !!displayed)
      const from = e.target
      const fromTool = !fromRating && from instanceof HTMLElement && !isRatingShortcutTarget(from)
      keyboardMove.current = fromTool && (!next || next !== displayed?.path)
        ? { from, path: next ?? path, paging: !next, delta }
        : null
    }

    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [blocked, canNext, canPrev, onClose, displayed, handleImageKey, onNavigate, onRate, onRatingSkipped,
    onGoToPosition, path, pending, waitingForImage])

  // The stage tracks fractional zoom. Only publish a change when the
  // toolbar's percentage, limits or actual-size toggle have changed.
  const { percent, min, max } = viewerZoom(base, scale)
  useLayoutEffect(() => {
    onZoomChange(displayed ? { percent, min, max, actual } : null)
  }, [percent, min, max, actual, displayed, onZoomChange])

  useLayoutEffect(() => {
    containerRef.current?.toggleAttribute('inert', blocked)
  }, [blocked, containerRef])

  useLayoutEffect(() => {
    if (requestedZoomPercent == null) return
    if (!displayed) return
    if (requestedZoomPercent === 'fit') {
      resetView()
      onZoomRequestConsumed?.()
    } else if (zoomToPercent(requestedZoomPercent)) {
      onZoomRequestConsumed?.()
    }
  }, [displayed, requestedZoomPercent, onZoomRequestConsumed, resetView, zoomToPercent])

  return (
    <div
      ref={containerRef}
      role="dialog"
      aria-modal={false}
      aria-label="Image viewer"
      data-current-path={path}
      data-presented-path={presented?.request.path ?? ''}
      data-viewer-loading-state={viewerLoadingState}
      aria-busy={pending || undefined}
      aria-hidden={blocked || undefined}
      tabIndex={-1}
      className={`toolbar-offset touch-none absolute inset-0 left-[var(--overlay-left)] right-[var(--overlay-right)] flex items-start justify-start bg-bg z-viewer overflow-hidden ${dragging ? 'cursor-grabbing select-none' : scale > 1 ? 'cursor-grab' : 'viewer-at-fit'}`}
      {...closeHandlers}
      onContextMenu={event => {
        if (event.target instanceof Element && event.target.closest('button, input, textarea, a')) return
        event.preventDefault()
        if (!pending) onImageActions?.({ x: event.clientX, y: event.clientY })
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onLostPointerCapture={handlePointerCancel}
    >
      {/* Keep the toolbar label bound to the decoded image during navigation. */}
      {nameSlot && presented && !blocked && createPortal(
        <MediaFilename
          className="viewer-filename"
          path={presented.request.path}
          label={galleryPathLabel(presented.request.path)}
        />,
        nameSlot,
      )}
      {showLoader && !failure && !ratingNoticeVisible && (
        <div data-viewer-loader="neutral" className="media-loading-status" role="status">
          {heldTarget && heldTarget !== 'outside'
            ? <>Going to image<span aria-hidden="true"> {heldTarget.current.toLocaleString()}</span>…</>
            : compressedPreviews ? 'Loading preview…' : 'Loading image…'}
        </div>
      )}
      {!pending && paging && !failure && !columnNotice && (
        <div className="media-loading-status" role={paging === 'changed' ? 'status' : 'alert'}>
          {paging === 'changed' ? 'Results changed. Go back to continue in the updated gallery.' : paging === 'earlierError'
            ? 'Couldn’t load earlier images. Try Previous image again.'
            : 'Couldn’t load more images. Try Next image again.'}
        </div>
      )}
      {columnNotice}
      {failure && !(columnRejected && loadError?.category === 'image_column_changed') && (
        <MediaErrorOverlay
          key={presented?.request.path}
          message={failure}
          preview={!!presented?.request.preview}
          pending={pending}
          retrying={showLoader && presented?.request.path === path}
          onRetry={loadError?.retryable ? () => setRetry({ source, attempt: attempt + 1 }) : null}
        />
      )}
      {layers.map((layer) => (
        <ViewerImage
          key={layer.key}
          request={layer}
          label={galleryPathLabel(layer.path)}
          active={key === layer.key}
          presentedKey={displayed?.key}
          transform={imageTransformStyle({ base, scale, tx, ty })}
          onSettled={waitingForImage && key === layer.key && !waitForPresentation ? settle : undefined}
        />
      ))}
    </div>
  )
}
