import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { ArrowLeft, ArrowUpToLine, ChevronLeft, ChevronRight, Minus, Plus } from 'lucide-react'
import { MIN_IMAGE_SCALE, MAX_IMAGE_SCALE } from '../../lib/imageTransform'
import { useModalDialog } from '../../shared/hooks/useModalDialog'
import { useDelayedVisibility } from '../../shared/hooks/useDelayedVisibility'
import { useMediaControlRef } from '../../shared/hooks/useImageGestures'
import { LAZY_SURFACE_LOADING_COPY_DELAY_MS } from '../../shared/ui/lazySurface'
import { useZoomPan } from '../../shared/hooks/useZoomPan'
import FitImageButton from '../../shared/ui/FitImageButton'
import MediaFilename from '../../shared/ui/MediaFilename'
import { revealRankOnFocus } from './hooks/useRankingKeyboard'
import { getFullscreenKeyAction } from './model/keyboard'
import { RankingSaveStatus } from './RankingSaveStatus'
import type { LabeledImage, LabeledInstance } from './imageLabels'
import type { InstanceSession } from './model/session'

type Props = {
  instance: LabeledInstance
  session: InstanceSession
  target: LabeledImage
  canWrite: boolean
  retrySave: () => void
  review: () => void
  onClose: () => void
  onSelect: (id: string) => void
  onDecoded: (id: string) => void
  onAssign: (rank: number | null) => void
}

export default function RankingFullscreen({
  instance, session, target, canWrite, retrySave, review, onClose, onSelect, onAssign, onDecoded,
}: Props) {
  const dialog = useModalDialog()
  const retryRef = useMediaControlRef<HTMLButtonElement>()
  const {
    containerRef, imgRef, scale, base, tx, ty, dragging, prepareImagePromotion, resetView,
    zoomToPercent, handleImageKey, handlePointerDown, handlePointerMove, handlePointerUp, handlePointerCancel,
  } = useZoomPan()
  const [presented, setPresented] = useState<LabeledImage | null>(null)
  const [failed, setFailed] = useState<LabeledImage | null>(null)
  const current = useRef(target)
  current.current = target
  const ready = target === presented
  const pending = !ready && failed !== target
  const showLoading = useDelayedVisibility(pending, LAZY_SURFACE_LOADING_COPY_DELAY_MS)
  const targetIndex = instance.images.indexOf(target)
  const selectedRank = session.board.rankColumns.findIndex((ids) => presented && ids.includes(presented.image_id))

  // Navigation and reflow can hide, remove or disable a focused button.
  // Wait for the browser's focus change before restoring keyboard control.
  useLayoutEffect(() => {
    const modal = dialog.current
    if (!modal) return
    const restoreFocus = ({ target, relatedTarget }: FocusEvent) => {
      if (relatedTarget || !(target instanceof HTMLElement)) return
      queueMicrotask(() => {
        if (!modal.open || document.activeElement !== document.body) return
        if (!target.isConnected || target.matches(':disabled') || !target.getClientRects().length) {
          modal.focus({ preventScroll: true })
        }
      })
    }
    modal.addEventListener('focusout', restoreFocus, true)
    return () => modal.removeEventListener('focusout', restoreFocus, true)
  }, [dialog])

  const choices = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const strip = choices.current
    if (!strip) return
    const reveal = () => {
      const choice = strip.querySelector('button:focus-visible') ?? strip.querySelector('[aria-pressed="true"]')
      if (choice) choice.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      else strip.scrollTo(0, 0)
    }
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(strip)
    return () => observer.disconnect()
  }, [selectedRank, presented])

  // Decode the actual element we will reveal. A failed or superseded target
  // cannot reset the previous image's transform, label or rank.
  async function decode(element: HTMLImageElement, image: LabeledImage) {
    try {
      await element.decode()
    } catch {
      if (element.isConnected && image === current.current) setFailed(image)
      return
    }
    if (!element.isConnected || image !== current.current || !prepareImagePromotion(element)) return
    imgRef.current = element
    setPresented(image)
    onDecoded(image.image_id)
    setFailed(null)
  }

  function navigate(delta: number) {
    const image = instance.images[targetIndex + delta]
    if (!image) return
    setFailed(null)
    onSelect(image.image_id)
  }

  function handleKey(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || event.nativeEvent.isComposing) return
    if (presented && handleImageKey(event.nativeEvent)) return
    const action = getFullscreenKeyAction(event.key, instance.max_ranks)
    if (action.type === 'fullscreen-nav') {
      event.preventDefault()
      navigate(action.direction === 'prev' ? -1 : 1)
    } else if (action.type === 'assign-rank') {
      event.preventDefault()
      if (!ready || !canWrite || event.repeat) return
      if (choices.current?.contains(document.activeElement)) {
        choices.current.querySelectorAll('button')[action.rankIndex]?.focus()
      }
      onAssign(action.rankIndex)
    }
  }

  const visible = presented ? [presented] : []
  const images = ready || failed === target ? visible : [...visible, target]
  const zoom = base * scale * 100

  return (
    <dialog
      ref={dialog}
      className="ranking-fullscreen"
      aria-label="Rank image"
      data-fullscreen-target-id={target.image_id}
      data-fullscreen-presented-id={presented?.image_id ?? ''}
      data-fullscreen-error-id={failed === target ? target.image_id : undefined}
      onKeyDown={handleKey}
      onClose={(event) => { if (!event.currentTarget.open) onClose() }}
    >
      <header className="ranking-fullscreen-header">
        <button data-initial-focus className="btn btn-ghost" aria-label="Back to ranking" onClick={onClose} title="Back to ranking (Esc)">
          <ArrowLeft size={18} aria-hidden /><span>Back</span>
        </button>
        <div className="ranking-fullscreen-meta">
          {presented && (
            <>
              <strong>{instance.images.indexOf(presented) + 1} / {instance.images.length}</strong>
              <MediaFilename path={presented.source_path} label={presented.label} />
            </>
          )}
        </div>
        <div className="ranking-zoom">
          <button className="btn btn-icon btn-ghost" aria-label="Zoom out" onClick={() => zoomToPercent(zoom / 1.25)} disabled={!presented || scale <= MIN_IMAGE_SCALE}>
            <Minus size={17} aria-hidden />
          </button>
          <FitImageButton percent={presented ? zoom : null} onFit={resetView} />
          <button className="btn btn-icon btn-ghost" aria-label="Zoom in" onClick={() => zoomToPercent(zoom * 1.25)} disabled={!presented || scale >= MAX_IMAGE_SCALE}>
            <Plus size={17} aria-hidden />
          </button>
        </div>
        <button className="btn btn-icon btn-ghost" aria-label="Previous image" title="Previous image (A)" onClick={() => navigate(-1)} disabled={!targetIndex}>
          <ChevronLeft size={19} aria-hidden />
        </button>
        <button className="btn btn-icon btn-ghost" aria-label="Next image" title="Next image (D)" onClick={() => navigate(1)} disabled={targetIndex === instance.images.length - 1}>
          <ChevronRight size={19} aria-hidden />
        </button>
      </header>
      <div
        ref={containerRef}
        className={`ranking-fullscreen-stage ${dragging ? 'is-dragging' : ''}`}
        aria-busy={pending}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onLostPointerCapture={handlePointerCancel}
        onDoubleClick={resetView}
      >
        {images.map((image) => {
          const displayed = image === presented
          return (
            <img
              key={image.image_id}
              data-fullscreen-image-id={displayed ? image.image_id : undefined}
              className="ranking-fullscreen-image"
              src={image.url}
              alt={image.label}
              draggable={false}
              aria-hidden={!displayed}
              onLoad={(event) => { if (!displayed) void decode(event.currentTarget, image) }}
              onError={() => { if (image === current.current) setFailed(image) }}
              style={displayed ? { transform: `translate(${tx}px, ${ty}px) scale(${base * scale})` } : { visibility: 'hidden' }}
            />
          )
        })}
        {pending && showLoading && <span className="ranking-image-status" role="status">Loading image…</span>}
        {failed === target && (
          <div className="ranking-image-status" role="alert" onPointerDown={(event) => event.stopPropagation()}>
            <span title={target.source_path}>Couldn’t load {target.label}</span>
            <button ref={retryRef} className="btn btn-sm" onClick={() => setFailed(null)}>Retry</button>
          </div>
        )}
      </div>
      <footer className="ranking-fullscreen-footer" data-readonly={!canWrite}>
        <RankingSaveStatus session={session} review={review} canWrite={canWrite} retry={retrySave} />
        {canWrite ? (
          <>
            <div ref={choices} className="ranking-choices" role="group" aria-label="Rank">
              {session.board.rankColumns.map((_, index) => (
                <button
                  type="button"
                  key={index}
                  disabled={!ready}
                  aria-pressed={index === selectedRank}
                  aria-keyshortcuts={index < 9 ? String(index + 1) : undefined}
                  className="btn"
                  onFocus={revealRankOnFocus}
                  onClick={() => onAssign(index)}
                  aria-label={`Rank ${index + 1}`}
                >
                  {index + 1}
                </button>
              ))}
            </div>
            <button className="btn btn-ghost" aria-label="Unassign image" title="Unassign image" disabled={!ready || selectedRank < 0} onClick={() => onAssign(null)}>
              <ArrowUpToLine size={16} aria-hidden /><span>Unassign</span>
            </button>
          </>
        ) : (
          <span aria-live="polite">{presented && (selectedRank < 0 ? 'Unassigned' : `Rank ${selectedRank + 1}`)}</span>
        )}
      </footer>
    </dialog>
  )
}
