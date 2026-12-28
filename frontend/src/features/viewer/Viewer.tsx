import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { imageTransformStyle, viewerZoom, type ViewerZoom } from '../../lib/imageTransform'
import { galleryPathLabel } from '../../lib/imageLabels'
import { decodeImage, useOriginalImage } from '../media/useOriginalImage'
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
import { directOriginalImageUrl, originalMediaUnsupportedReason } from '../media/originalImageResource'
import { mediaErrorSummary, type MediaResourceError } from '../../lib/mediaResourceState'
import type { BrowseItemPayload, StarRating } from '../../lib/types'

const VIEWER_LOADER_DELAY_MS = 150

type ViewerRequest = {
  key: string
  path: string
  direct: string | null
  unsupported: string | null
}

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
) {
  const displayed = presented && !presented.error && !presented.request.unsupported ? presented.request : null
  if (!displayed && presented?.request.key === requested.key) return { displayed, layers: [] }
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
  const { path, direct, unsupported } = request
  const { url, error, onError } = useOriginalImage(path, direct, unsupported)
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
      data-viewer-image={isPresented ? 'full' : 'candidate'}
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
  onClose: () => void
  onNavigate: (delta: number) => string | undefined
  canPrev?: boolean
  canNext?: boolean
  onZoomChange: (zoom: ViewerZoom | null) => void
  waitForPresentation: boolean
  requestedZoomPercent?: number | 'fit' | null
  onPresented: (identity: string) => void
  onRate?: (value: StarRating) => void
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
  onClose,
  onNavigate,
  canPrev = false,
  canNext = false,
  onZoomChange,
  waitForPresentation,
  onPresented,
  onRate,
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
    actual,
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
  const keyboardMove = useRef<{ from: HTMLElement; path: string; delta: -1 | 1 } | null>(null)
  const [loadingKey, setLoadingKey] = useState<string | null>(null)
  const direct = directOriginalImageUrl(item, proxyHttpOriginals)
  const unsupported = originalMediaUnsupportedReason(item)
  const source = [identity, direct, unsupported].join('\u0000')
  const attempt = retry?.source === source ? retry.attempt : 0
  const key = `${source}\u0000${attempt}`
  // Only a proxy failure offers Retry. Skip the failed direct URL unless
  // the source changes, for example when a signed URL is renewed.
  const request = { key, path, direct: attempt ? null : direct, unsupported }
  const pending = presented?.request.key !== key
  const { displayed, layers } = viewerImageLayers(request, presented)
  const loadError = presented?.error
  const failure = loadError ? mediaErrorSummary(loadError) : presented?.request.unsupported
  const showLoader = pending && loadingKey === key
  const viewerLoadingState = pending
    ? showLoader ? 'loading' : 'pending'
    : unsupported ? 'unsupported' : loadError ? 'error' : 'ready'
  const closeHandlers = useCloseOnDoubleClick(onClose, shouldSuppressSurfaceClick)

  const settle = (image: HTMLImageElement | null, error: MediaResourceError | null) => {
    if (image && !prepareImagePromotion(image, displayed?.path === path)) return
    imgRef.current = image
    setPresented({ request, error })
    onPresented(identity)
  }

  useLayoutEffect(() => {
    setLoadingKey(null)
    if (!pending) return
    const id = window.setTimeout(() => setLoadingKey(key), VIEWER_LOADER_DELAY_MS)
    return () => window.clearTimeout(id)
  }, [key, pending])

  // A closed tool keeps its opener focused and protected from rating keys.
  // Hand focus back to navigation only when the requested photo is ready.
  useLayoutEffect(() => {
    const move = keyboardMove.current
    if (!move) return
    const cancel = () => { keyboardMove.current = null }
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
    window.addEventListener('pointerdown', cancel, options)
    window.addEventListener('click', cancel, options)
    window.addEventListener('wheel', cancel, { ...options, passive: true })
    return () => events.abort()
  }, [blocked, columnRejected, displayed, path, pending])

  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A shortcut can toggle a docked panel without moving focus.
      if (hasShortcutModifier(e)) keyboardMove.current = null
      if (e.defaultPrevented || e.isComposing || blocked) return
      if (isKeyboardRegionTarget(e.target) || hasActiveShortcutPopup()) return
      const rating = ratingShortcutValue(e)
      if (rating !== undefined && onRate && isRatingShortcutTarget(e.target)) {
        e.preventDefault()
        if (!e.repeat && !pending && displayed?.path === path) onRate(rating)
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
      const next = onNavigate(delta)
      const from = e.target
      const fromTool = from instanceof HTMLElement && !isRatingShortcutTarget(from)
      keyboardMove.current = fromTool && next && next !== displayed?.path
        ? { from, path: next, delta }
        : null
    }

    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [blocked, canNext, canPrev, onClose, displayed, handleImageKey, onNavigate, onRate, path, pending])

  useLayoutEffect(() => {
    onZoomChange(displayed ? viewerZoom(base, scale, actual) : null)
  }, [base, scale, actual, displayed, onZoomChange])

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
      {showLoader && !failure && (
        <div data-viewer-loader="neutral" className="media-loading-status" role="status">
          Loading image…
        </div>
      )}
      {columnNotice}
      {failure && !(columnRejected && loadError?.category === 'image_column_changed') && (
        <MediaErrorOverlay
          key={presented?.request.path}
          message={failure}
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
          onSettled={pending && key === layer.key && !waitForPresentation ? settle : undefined}
        />
      ))}
    </div>
  )
}
