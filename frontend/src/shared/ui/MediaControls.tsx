import type { ReactNode, Ref } from 'react'
import { ArrowLeft, ChevronLeft, ChevronRight, Minus, Plus } from 'lucide-react'
import './mediaControls.css'

type NavigationProps = {
  backLabel: string
  onBack?: () => void
  backRef?: Ref<HTMLButtonElement>
  step: 'image' | 'pair' | null
  previous?: () => void
  next?: () => void
}

// Leave the endpoints focusable so the reverse shortcut still works
// after navigating to the first or last image.
export function MediaNavigation({ backLabel, onBack, backRef, step, previous, next }: NavigationProps) {
  return (
    <div className="media-navigation" data-image-navigation>
      {onBack && (
        <div data-toolbar-slot="back">
          <button
            type="button"
            ref={backRef}
            data-toolbar-control="back"
            data-dismiss-overlay
            data-initial-focus
            className="btn btn-ghost toolbar-back-btn"
            onClick={onBack}
            title={`${backLabel} (Esc)`}
            aria-label={backLabel}
          >
            <ArrowLeft size={17} aria-hidden />
            <span className="toolbar-back-label">Back</span>
          </button>
        </div>
      )}
      {step && (
        <div className="toolbar-nav" data-toolbar-slot="nav" data-image-navigation>
          <button type="button" className="btn btn-icon btn-ghost"
            data-toolbar-control="previous-image" title={`Previous ${step} (Left arrow or A)`}
            onClick={previous} aria-label={`Previous ${step}`} aria-disabled={!previous}>
            <ChevronLeft size={18} aria-hidden />
          </button>
          <button type="button" className="btn btn-icon btn-ghost"
            data-toolbar-control="next-image" title={`Next ${step} (Right arrow or D)`}
            onClick={next} aria-label={`Next ${step}`} aria-disabled={!next}>
            <ChevronRight size={18} aria-hidden />
          </button>
        </div>
      )}
    </div>
  )
}

type ZoomProps = {
  children: ReactNode
  steps?: { zoomOut?: () => void; zoomIn?: () => void }
  toggleActualSize?: () => void
  actual?: boolean
  preview?: boolean
  side?: string
}

export function MediaZoom({ children, steps, toggleActualSize, actual = false, preview, side }: ZoomProps) {
  const ratio = side ? `${side} 1:1` : '1:1'
  const source = preview ? ' of preview' : ''
  const hint = side ? `Actual size of image ${side}` : `Actual size${source}`
  return (
    <div className="media-zoom">
      {steps && (
        <button type="button" className="btn btn-icon btn-ghost" onClick={steps.zoomOut}
          aria-disabled={!steps.zoomOut} aria-label="Zoom out" title="Zoom out (−)" aria-keyshortcuts="-">
          <Minus size={17} aria-hidden />
        </button>
      )}
      {children}
      {steps && (
        <button type="button" className="btn btn-icon btn-ghost" onClick={steps.zoomIn}
          aria-disabled={!steps.zoomIn} aria-label="Zoom in" title="Zoom in (+)" aria-keyshortcuts="Plus Shift+= =">
          <Plus size={17} aria-hidden />
        </button>
      )}
      <button type="button" className="btn btn-ghost media-actual" onClick={toggleActualSize}
        aria-disabled={!toggleActualSize} aria-pressed={actual} aria-label={`${ratio} actual size${source}`}
        title={actual ? 'Return to fit (Z)' : `${hint} (Z)`} aria-keyshortcuts="Z">
        {ratio}
      </button>
    </div>
  )
}
