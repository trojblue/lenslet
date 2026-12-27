import { useCallback, useId, useRef, useState } from 'react'
import { Check, CloudOff, CloudAlert, Cloud, Copy, UsersRound, Pencil, History, LockKeyhole } from 'lucide-react'
import type { SyncStatus } from '../../api/items'
import type { PresenceEvent } from '../../lib/types'
import { usePopoverDismiss } from '../hooks/usePopoverDismiss'
import { ClipboardFallback, useClipboardCopy } from './toolbar/clipboard'
import { useToolbarPanel } from './toolbar/useToolbarPanel'

export type SyncIndicatorState = 'connecting' | 'offline' | 'unstable' | 'recent' | 'editing' | 'live'

export type SyncIndicatorData = {
  state: SyncIndicatorState
  presence?: PresenceEvent
  syncStatus: SyncStatus
  readOnly: boolean
  review?: { path: string; onReview: () => void }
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
  editing: Pencil,
  live: UsersRound,
}

const PREVIEW_COUNT = 2

function saveLabel(status: SyncStatus, hasDraft: boolean, readOnly: boolean) {
  if (status.state === 'error') return status.message || 'Unsaved changes'
  if (hasDraft) return 'Unsaved changes'
  if (status.state === 'saving') return 'Saving…'
  if (status.state === 'syncing') return 'Syncing…'
  return readOnly ? 'Read-only' : 'Saved'
}

function RecentEdits({ entries }: { entries: SyncIndicatorData['recentTouches'] }) {
  const { copy, copying, state } = useClipboardCopy()
  const [expanded, setExpanded] = useState(false)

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
    <div className="sync-indicator-section">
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
  presence,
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
  const summary = [
    syncLabel,
    connectionLabel,
    presence && `${presence.viewing} viewing, ${presence.editing} editing`,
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
            {!isNarrow && presence && !readOnly && (
              <span className="sync-indicator-count">{presence.viewing}</span>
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
              <strong>{syncLabel}</strong><span className="text-muted">{connectionLabel}</span>
            </div>
            {presence && <div className="flex gap-4 text-muted mt-1">
              <span>{presence.viewing} viewing</span><span>{presence.editing} editing</span>
            </div>}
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
              <span className="shrink-0 text-accent">Review</span>
              <bdi className="min-w-0 break-all whitespace-pre-wrap">{review.path}</bdi>
            </button>
          )}
          {recentTouches.length > 0 && <RecentEdits entries={recentTouches} />}
        </div>
      )}
    </div>
  )
}
