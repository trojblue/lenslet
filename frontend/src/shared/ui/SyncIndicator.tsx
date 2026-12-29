import { useCallback, useId, useRef, useState } from 'react'
import { Check, CloudOff, CloudAlert, Cloud, Copy, UsersRound, Pencil, History, LockKeyhole } from 'lucide-react'
import type { SyncStatus } from '../../api/items'
import { usePopoverDismiss } from '../hooks/usePopoverDismiss'
import { ClipboardFallback, useClipboardCopy } from './toolbar/clipboard'
import { useToolbarPanel } from './toolbar/useToolbarPanel'

export type SyncIndicatorState = 'connecting' | 'offline' | 'unstable' | 'recent' | 'live'

export type SyncIndicatorData = {
  state: SyncIndicatorState
  viewerCount?: number
  syncStatus: SyncStatus
  readOnly: boolean
  review?: { path: string; label: string; detail: string; onReview: () => void }
  connectionLabel: string
  lastEditedLabel: string
  hasEdits: boolean
  hasDraft: boolean
  recentTouches: Array<{
    path: string
    label: string
    timeLabel: string
  }>
}

type SyncIndicatorProps = SyncIndicatorData & {
  isNarrow: boolean
}

const STATUS_ICON = {
  connecting: Cloud,
  offline: CloudOff,
  unstable: CloudAlert,
  recent: History,
  live: UsersRound,
}

const PREVIEW_COUNT = 2

function saveLabel(status: SyncStatus, hasDraft: boolean, readOnly: boolean) {
  if (status.state === 'error') return status.message || 'Unsaved changes'
  if (hasDraft) return 'Unsaved changes'
  if (status.state === 'syncing') return 'Syncing…'
  // The workspace also reports pending saves made by other reviewers.
  if (readOnly) return 'Read-only'
  return status.state === 'saving' ? 'Saving…' : 'Saved'
}

function RecentEdits({ entries: latest }: { entries: SyncIndicatorData['recentTouches'] }) {
  const { copy, copying, state } = useClipboardCopy()
  const [expanded, setExpanded] = useState(false)
  // A new edit can push the focused row behind Show more, or put a
  // different path under the pointer just before a click.
  const [held, setHeld] = useState<typeof latest>()
  const entries = held ?? latest

  function renderEdit({ path, label, timeLabel }: SyncIndicatorData['recentTouches'][number]) {
    const status = state?.key === path ? state.status : null
    const Icon = status === 'copied' ? Check : Copy
    return (
      <li key={path}>
        <button
          type="button"
          className="sync-indicator-item-name"
          aria-description={timeLabel}
          aria-disabled={copying}
          aria-busy={status === 'copying'}
          title={`Copy image path\n${path}`}
          onClick={() => copy(path, path)}
        >
          <span><span className="sr-only">Copy image path </span><bdi>{label}</bdi></span>
          <span className="sync-indicator-item-time tabular-nums" aria-hidden data-time={timeLabel}>
            <span>{status === 'copying' ? 'Copying…' : status === 'copied' ? 'Copied' : timeLabel}</span>
          </span>
          <Icon size={15} aria-hidden />
        </button>
        {status === 'failed' && <ClipboardFallback label="Image path" text={path} />}
      </li>
    )
  }

  return (
    <div
      className="sync-indicator-section"
      onPointerEnter={() => setHeld(entries)}
      onPointerLeave={({ currentTarget }) => {
        if (!currentTarget.matches(':focus-within')) setHeld(undefined)
      }}
      onFocus={() => setHeld(entries)}
      onBlur={({ currentTarget, relatedTarget }) => {
        if (!currentTarget.contains(relatedTarget) && !currentTarget.matches(':hover')) setHeld(undefined)
      }}
    >
      <h3>Recent edits</h3>
      <ul>{entries.slice(0, PREVIEW_COUNT).map(renderEdit)}</ul>
      {entries.length > PREVIEW_COUNT && (
        <button type="button" className="btn btn-sm btn-ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? 'Show less' : 'Show more'}
        </button>
      )}
      {expanded && <ul>{entries.slice(PREVIEW_COUNT).map(renderEdit)}</ul>}
      <span className="sr-only" role="status">{state?.status === 'copied' ? 'Image path copied' : ''}</span>
    </div>
  )
}

export default function SyncIndicator({
  state,
  viewerCount,
  syncStatus,
  readOnly,
  review,
  connectionLabel,
  lastEditedLabel,
  hasEdits,
  hasDraft,
  recentTouches,
  isNarrow,
}: SyncIndicatorProps): JSX.Element {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const { triggerRef, panelProps } = useToolbarPanel({
    open,
    onClose: () => setOpen(false),
    width: 260,
    maxHeight: 360,
    align: 'right',
    focus: 'panel',
  })
  const dialogId = useId()
  const summaryId = useId()
  const reviewButton = useRef<HTMLButtonElement | null>(null)
  // A peer can resolve this edit while the action has keyboard focus. Keep
  // focus in the open dialog without selecting the next photo's action.
  const bindReview = useCallback((button: HTMLButtonElement | null) => {
    if (!button && reviewButton.current === document.activeElement) {
      panelProps.ref.current?.focus({ preventScroll: true })
    }
    reviewButton.current = button
  }, [panelProps.ref])

  const syncLabel = saveLabel(syncStatus, hasDraft, readOnly)
  const showDraft = hasDraft && state !== 'unstable' && state !== 'offline'
  const showLock = readOnly && state !== 'offline' && state !== 'unstable'
  const StatusIcon = showDraft ? Pencil : showLock ? LockKeyhole : STATUS_ICON[state]
  const viewing = viewerCount && !readOnly ? `${viewerCount} viewing with edit access` : undefined
  const summary = [
    syncLabel,
    readOnly && syncLabel !== 'Read-only' && 'Read-only',
    connectionLabel,
    viewing,
  ].filter(Boolean).join(', ')

  usePopoverDismiss(open, rootRef, () => setOpen(false))

  return (
    <div ref={rootRef} className="sync-indicator">
      <button
        ref={triggerRef}
        type="button"
        className="sync-indicator-button"
        onClick={() => setOpen((value) => !value)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? dialogId : undefined}
        aria-label={`Sync status, ${summary}`}
        title={summary}
      >
        {(!showDraft || isNarrow) && (
          <>
            <StatusIcon className={`sync-state-${showDraft ? 'editing' : state}`} size={17} aria-hidden />
            {readOnly && <span className="sync-permission">Read-only</span>}
            {!isNarrow && !readOnly && (
              <span className="sync-indicator-count min-w-[2ch] text-left">{viewerCount}</span>
            )}
          </>
        )}
        {!isNarrow && (
          <span className="sync-indicator-local" data-active={showDraft} hidden={!showDraft}>
            {showDraft ? 'Unsaved' : null}
          </span>
        )}
      </button>
      {open && (
        <div
          {...panelProps}
          id={dialogId}
          role="dialog"
          tabIndex={-1}
          aria-label="Sync status"
          aria-describedby={summaryId}
          className="sync-indicator-card scrollbar-thin"
        >
          <div id={summaryId}>
            <div className="flex justify-between items-start gap-3">
              <strong>{syncLabel}</strong><span className="shrink-0 text-muted">{connectionLabel}</span>
            </div>
            {!readOnly && <div className="text-muted mt-1 min-h-[1lh]">{viewing}</div>}
            {hasEdits && !recentTouches.length && <div className="text-muted">Last edited {lastEditedLabel}</div>}
            {hasDraft && <div className="text-accent">Leave the field to save.</div>}
          </div>
          {review && (
            <button
              key={review.path}
              ref={bindReview}
              type="button"
              className="mt-1 flex min-h-11 w-full items-center gap-2 rounded px-1 text-left hover:bg-[var(--hover)]"
              onClick={() => {
                setOpen(false)
                review.onReview()
              }}
            >
              <span className="shrink-0 text-accent">{review.label}</span>
              <bdi className="min-w-0 break-all whitespace-pre-wrap">{review.detail}</bdi>
            </button>
          )}
          {recentTouches.length > 0 && <RecentEdits entries={recentTouches} />}
        </div>
      )}
    </div>
  )
}
