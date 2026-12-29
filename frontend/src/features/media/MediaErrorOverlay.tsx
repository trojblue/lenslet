import { useLayoutEffect, useRef } from 'react'
import { useMediaControlRef } from '../../shared/hooks/useImageGestures'

type RetryProps = {
  side?: 'A' | 'B'
  pending: boolean
  retrying: boolean
  onRetry: () => void
}

function MediaRetryButton({ side, pending, retrying, onRetry }: RetryProps) {
  const label = retrying ? 'Retrying' : 'Retry'
  const disabled = pending || retrying
  const ref = useMediaControlRef<HTMLButtonElement>()
  return (
    <button
      ref={ref}
      type="button"
      className="btn btn-sm media-retry"
      aria-label={side ? `${label} image ${side}` : undefined}
      aria-disabled={disabled}
      aria-busy={retrying || undefined}
      onClick={() => { if (!disabled) onRetry() }}
    >
      {label}
    </button>
  )
}

type Props = Omit<RetryProps, 'onRetry'> & {
  message: string
  preview?: boolean
  onRetry: (() => void) | null
}

export default function MediaErrorOverlay({ side, message, preview, pending, retrying, onRetry }: Props) {
  const ref = useRef<HTMLDivElement | null>(null)
  const panelRef = useMediaControlRef(ref)
  const hasRetry = Boolean(onRetry)
  const heading = side ? `Could not open image ${side}` : preview ? 'Could not load preview' : 'Could not open image'
  useLayoutEffect(() => {
    const panel = ref.current
    if (!panel || hasRetry) return
    // Retry already lets keyboard users scroll a long diagnostic. A terminal
    // message without that control needs its own tab stop only if clipped.
    const measure = () => {
      if (panel.scrollHeight > panel.clientHeight) panel.tabIndex = 0
      else panel.removeAttribute('tabindex')
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(panel)
    return () => {
      observer.disconnect()
      panel.removeAttribute('tabindex')
    }
  }, [hasRetry, message, preview, side])

  return (
    <div
      ref={panelRef}
      className={`media-error-overlay media-error-overlay-${side ? 'compare' : 'viewer'}`}
      data-side={side}
      role="alert"
    >
      <strong className={side ? undefined : 'media-error-title'}>
        {side && preview
          ? <>Preview only<span className="sr-only"> for image {side}</span></>
          : heading}
      </strong>
      <span className={side ? undefined : 'media-error-message'}>{message}</span>
      {onRetry && <MediaRetryButton side={side} pending={pending} retrying={retrying} onRetry={onRetry} />}
    </div>
  )
}
