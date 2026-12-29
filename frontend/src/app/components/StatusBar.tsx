import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, CircleAlert, History, X } from 'lucide-react'
import type { HealthResponse } from '../../lib/types'
import { useDelayedVisibility } from '../../shared/hooks/useDelayedVisibility'
import { usePopoverDismiss } from '../../shared/hooks/usePopoverDismiss'
import { focusToolbarControl } from '../../shared/ui/toolbar/useToolbarFocus'
import { GRID_PRESENTATION_GRACE_MS } from '../hooks/useGridPresentation'
import type { ActionFeedback } from '../model/actionFeedback'

type HealthIndexing = HealthResponse['indexing'] | null

export type StatusBarProps = {
  onRetrySelection?: () => void
  resultsFailure?: { retrying: boolean; onRetry: () => void }
  partialSelection?: { message: string; onDismiss: () => void } | null
  indexing?: HealthIndexing
  updateCount: number
  onRevealOffView: () => void
  onClearOffView: () => void
  browserZoomPercent?: number | null
  onDismissBrowserZoomWarning?: () => void
  tableSourceWarning?: string | null
  derivedMetricWarning?: string | null
  onDismissTableSourceWarning?: () => void
}

type Notice = {
  message: string
  shortMessage?: string
  announcedByGrid?: boolean
  error?: boolean
  onRetry?: () => void
  retrying?: boolean
  recovery?: ActionFeedback['recovery']
  dismissLabel?: string
  onDismiss?: () => void
  onReveal?: () => void
  count?: number
}

const usePrepaint = typeof window === 'undefined' ? useEffect : useLayoutEffect

// The full message lives outside the scrolling rail. Its trigger can vanish
// on resize even while the rest of the notice stays put.
function restoreRailFocus(element: HTMLElement) {
  const active = document.activeElement
  if (!active) return
  if (element.contains(active) ||
    (active.id && element.querySelector('[aria-expanded="true"]')?.getAttribute('aria-controls') === active.id)) {
    const stack = element.closest('[data-grid-top-stack]')
    stack?.querySelector<HTMLElement>('[data-grid-top-rail]')?.focus({ preventScroll: true })
  }
}

function NoticeText({ message }: { message: string }) {
  const root = useRef<HTMLSpanElement>(null)
  const label = useRef<HTMLSpanElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const id = useId()
  const [clipped, setClipped] = useState(false)
  const [open, setOpen] = useState(false)
  const host = open ? root.current?.closest('[data-grid-top-stack]') : null
  usePopoverDismiss(open, root, () => setOpen(false), panel)

  usePrepaint(() => {
    const slot = root.current
    const text = label.current
    if (!slot || !text) return
    const measure = () => {
      const overflow = text.scrollWidth > slot.clientWidth + 1
      setClipped(overflow)
      if (!overflow) {
        restoreRailFocus(slot)
        setOpen(false)
      }
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(slot)
    return () => observer.disconnect()
  }, [message])

  usePrepaint(() => { if (host) panel.current?.focus({ preventScroll: true }) }, [host])

  return (
    <span ref={root} className="notice-text">
      <span ref={label} className="truncate">{message}</span>
      {clipped && (
        <button type="button" aria-label="Show full message" aria-haspopup="dialog"
          aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}>
          <ChevronDown size={15} aria-hidden />
        </button>
      )}
      {host && createPortal(
        <div ref={panel} id={id} className="notice-detail" tabIndex={-1}
          role="dialog" aria-label="Message details">
          {message}
        </div>,
        host,
      )}
    </span>
  )
}

export function ActionNotice({ feedback, onDismiss, floating }: {
  feedback: ActionFeedback
  onDismiss?: () => void
  floating?: boolean
}) {
  return (
    <StatusNotice action floating={floating} message={feedback.message} shortMessage={feedback.shortMessage}
      error={feedback.kind === 'error'} dismissLabel="Dismiss action status" onDismiss={onDismiss}
      recovery={feedback.recovery} />
  )
}

// A focused item can disappear without a click, e.g. on Back or a zoom reset.
export function useRailItemFocus<T extends HTMLElement = HTMLDivElement>(onRemove: (item: T) => void = restoreRailFocus) {
  const item = useRef<T | null>(null)
  return useCallback((element: T | null) => {
    if (!element && item.current) onRemove(item.current)
    item.current = element
  }, [onRemove])
}

function StatusNotice({
  message, shortMessage, announcedByGrid, error, dismissLabel, onDismiss, onReveal, onRetry, retrying, recovery, action, count, floating,
}: Notice & { action?: boolean; floating?: boolean }) {
  const notice = useRailItemFocus()
  const delayed = useDelayedVisibility(Boolean(retrying), GRID_PRESENTATION_GRACE_MS)
  const returnTo = useRef<HTMLElement | null>(null)
  usePrepaint(() => {
    if (floating && document.activeElement instanceof HTMLElement) returnTo.current = document.activeElement
  }, [floating, message])

  function returnFocus(button: HTMLButtonElement) {
    if (!floating) {
      button.closest<HTMLElement>('[data-grid-top-rail]')?.focus({ preventScroll: true })
      return
    }
    // A resize can move the notice into a temporary pane while the
    // original action is outside it, hidden, or no longer available.
    const pane = button.closest('.sidebar-pane[role="dialog"]')
    const target = returnTo.current
    if (target && target !== document.body && (!pane || pane.contains(target))) {
      target.focus({ preventScroll: true })
      if (document.activeElement === target) return
    }
    if (pane) pane.querySelector<HTMLElement>('.sidebar-close')?.focus({ preventScroll: true })
    else if (button.closest('[role="dialog"]')) focusToolbarControl('back')
  }

  return (
    <div
      ref={notice}
      className="grid-top-context-item gallery-notice"
      data-error={error || undefined}
      data-grid-top-action={action}
      data-floating={floating || undefined}
      data-updates={Boolean(onReveal) || undefined}
      role="status"
      aria-live={announcedByGrid ? 'off' : undefined}
    >
      {error && <CircleAlert size={15} aria-hidden />}
      {onReveal ? (
        <button type="button" className="gallery-tool view-updates" aria-label={`View ${message}`} onClick={onReveal}>
          <span className="update-caption"><span>View </span>{message}</span>
          <span className="update-count"><History size={16} aria-hidden />{count}</span>
        </button>
      ) : floating ? (
        <span className="notice-full" title={shortMessage ? message : undefined}>
          {shortMessage
            ? <><span aria-hidden>{shortMessage}</span><span className="sr-only">{message}</span></>
            : message}
        </span>
      ) : <NoticeText message={message} />}
      {recovery && (
        <button type="button" className="gallery-tool notice-retry" onClick={event => {
          if (floating && !event.detail) returnFocus(event.currentTarget)
          recovery.run()
        }}>{recovery.label}</button>
      )}
      {onRetry && (
        <button
          type="button"
          className="gallery-tool notice-retry"
          disabled={retrying}
          aria-busy={retrying}
          onClick={(event) => {
            returnFocus(event.currentTarget)
            onRetry()
          }}
        >{retrying && delayed ? 'Retrying…' : 'Retry'}</button>
      )}
      {onDismiss && (
        <button
          type="button"
          className="gallery-tool notice-dismiss"
          data-dismiss-overlay
          onClick={(event) => {
            returnFocus(event.currentTarget)
            onDismiss()
          }}
          aria-label={dismissLabel}
        >
          <X size={15} aria-hidden />
        </button>
      )}
    </div>
  )
}

function indexingLabel(indexing: NonNullable<HealthIndexing>): string {
  const { scope, done, total } = indexing
  const label = scope && scope !== '/' ? `Indexing in progress (${scope})` : 'Indexing in progress'
  if (typeof done !== 'number') return label
  const count = typeof total === 'number' ? `${Math.min(done, total)} of ${total}` : String(done)
  return `${label}. ${count} indexed`
}

function notices(props: StatusBarProps) {
  const entries = new Map<string, Notice>()
  if (props.onRetrySelection) {
    entries.set('selection', {
      message: 'Couldn’t check the selection',
      error: true,
      onRetry: props.onRetrySelection,
    })
  } else if (props.resultsFailure) {
    entries.set('results', {
      message: 'Couldn’t update results',
      error: true,
      ...props.resultsFailure,
    })
  } else if (props.partialSelection) {
    entries.set('partial-selection', {
      ...props.partialSelection,
      dismissLabel: 'Dismiss selection status',
      announcedByGrid: true,
    })
  }
  const { indexing, browserZoomPercent, tableSourceWarning, derivedMetricWarning, updateCount } = props
  if (indexing?.state === 'running') {
    entries.set('indexing-running', { message: indexingLabel(indexing) })
  }
  if (indexing?.state === 'error') {
    entries.set('indexing-error', {
      message: `Indexing failed. ${indexing.error || 'Check the Lenslet server logs.'}`,
      error: true,
    })
  }
  if (tableSourceWarning) {
    entries.set('table-source', {
      message: tableSourceWarning,
      error: true,
      dismissLabel: 'Dismiss image source warning',
      onDismiss: props.onDismissTableSourceWarning,
    })
  }
  if (derivedMetricWarning) {
    entries.set('derived-metric', { message: derivedMetricWarning, error: true })
  }
  if (typeof browserZoomPercent === 'number' && Math.abs(browserZoomPercent - 100) >= 2) {
    entries.set('browser-zoom', {
      message: `Browser zoom ${Math.round(browserZoomPercent)}%`,
      dismissLabel: 'Dismiss browser zoom warning',
      onDismiss: props.onDismissBrowserZoomWarning,
    })
  }
  if (updateCount) {
    entries.set('off-view', {
      count: updateCount,
      message: `${updateCount} ${updateCount === 1 ? 'update' : 'updates'}`,
      onReveal: props.onRevealOffView,
      dismissLabel: 'Dismiss updates',
      onDismiss: props.onClearOffView,
    })
  }
  return entries
}

export function statusBarContentKey(props: StatusBarProps): string {
  return Array.from(notices(props).keys()).join('\u0000')
}

export default function StatusBar(props: StatusBarProps): JSX.Element | null {
  const entries = notices(props)
  if (!entries.size) return null
  return (
    <div className="grid-top-status-list">
      {Array.from(entries, ([key, notice]) => <StatusNotice key={key} {...notice} />)}
    </div>
  )
}
