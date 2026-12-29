import { useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import {
  Braces, Check, Download, Expand, FolderSymlink, Link2, LocateFixed, RefreshCw, ScanSearch, Table2,
} from 'lucide-react'
import { pendingSidecarStatus, subscribeSyncStatus } from '../../api/items'
import type { ExportFormat } from '../../features/ratings/services/exportRatings'
import { FetchError, isImageColumnError } from '../../lib/fetcher'
import type { ContextMenuState, BrowseItemPayload } from '../../lib/types'
import { mediaErrorFromUnknown, mediaErrorSummary } from '../../lib/mediaResourceState'
import { ClipboardFallback, useClipboardCopy } from '../../shared/ui/toolbar/clipboard'
import { buildGalleryLink } from '../routing/viewStateUrl'
import ContextMenu, { type MenuItem } from './ContextMenu'
import {
  downloadOriginals, exportFolderMetadata, exportSelectionMetadata, metadataScope, resolveMenuSelection,
  type FolderOrder,
} from './menuExports'

interface AppContextMenuItemsProps {
  ctx: ContextMenuState
  filteredView: boolean
  viewLink: string | null
  previousOrder?: boolean
  folderOrder: FolderOrder
  galleryItems: BrowseItemPayload[]
  imageHeading?: string
  selectionOrder: string[]
  selectedItems: BrowseItemPayload[]
  itemDetailScope: string
  targetBlocked: boolean
  setCtx: (ctx: ContextMenuState | null) => void
  refreshEnabled: boolean
  onRefreshFolder: (path: string) => Promise<void>
  onOpenViewer?: (path: string) => void
  onGoToPosition?: () => void
  onFindSimilar?: (path: string) => void
  onActionStart?: () => void
  onActionError?: (action: string, error: unknown) => void
}

type CopyCommand = 'copy-link' | 'copy-view'
type Command = 'refresh' | 'view' | 'position' | 'similar' | 'download' | CopyCommand | ExportFormat
type PendingAction = { ctx: ContextMenuState; command: Command; controller: AbortController }
const LINK_LABEL = { tree: 'Folder link', grid: 'Image link', view: 'View link' } as const

function linkKind(ctx: ContextMenuState, command?: CopyCommand) {
  return ctx.kind !== 'tree' ? 'grid' : command === 'copy-view' ? 'view' : 'tree'
}

export function isDeviceOnlyLink(address: string): boolean {
  // URL normalizes abbreviated IPv4, expanded IPv6 and IPv4-mapped IPv6.
  const host = new URL(address).hostname.replace(/\.$/, '')
  return host === 'localhost' || host.endsWith('.localhost')
    || host === '0.0.0.0' || /^127(?:\.\d+){3}$/.test(host)
    || host === '[::]' || host === '[::1]' || host === '[::ffff:0:0]'
    || /^\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\]$/.test(host)
}

function confirmation(kind: keyof typeof LINK_LABEL, deviceOnly: boolean): string {
  return deviceOnly ? 'Link copied for this device only' : `${LINK_LABEL[kind]} copied`
}

function exportsMetadata(command: Command): boolean {
  return command === 'csv' || command === 'json'
}

function actionError(error: unknown): unknown {
  if (!(error instanceof FetchError)) return error
  if (error.imageColumnChanged) return error
  if (error.status === 401 || error.status === 403) return 'You don’t have permission.'
  if (error.status === 404) return 'The source is no longer available.'
  return 'Try again.'
}

function downloadError(failure: unknown, count: number): unknown {
  if (!(failure instanceof FetchError)) return 'Try again.'
  if (count > 1 && (failure.status === 404 || failure.status === 413)) {
    const detail = (failure.body as { detail?: { position?: number; limit_bytes?: number } } | null)?.detail
    const position = detail?.position
    if (position && Number.isInteger(position) && position > 0 && position <= count) {
      if (failure.status === 404) return `Image ${position} is missing. Deselect it and try again.`
      const limit = detail?.limit_bytes
      if (limit && Number.isSafeInteger(limit) && limit > 0) {
        return `Image ${position} exceeds ${limit / (1024 * 1024)} MiB. Deselect it and try again.`
      }
    }
    if (failure.status === 413) return 'Select fewer images. ZIPs must be under 2 GiB with at most 65,535 images.'
  }
  if (failure.status === 413) return mediaErrorSummary(mediaErrorFromUnknown(failure))
  return actionError(failure)
}

interface MenuOptions {
  ctx: ContextMenuState
  filteredView?: boolean
  hasViewLink?: boolean
  previousOrder?: boolean
  canOpenViewer?: boolean
  canGoToPosition?: boolean
  canFindSimilar: boolean
  refreshEnabled: boolean
  selectionReady: boolean
  metadataBlocked?: boolean
  copied?: CopyCommand
  deviceOnly?: boolean
  pending?: Command
  run: (command: Command) => void
}

export function buildMenuItems({
  ctx, filteredView, hasViewLink, previousOrder, canOpenViewer, canGoToPosition, canFindSimilar, refreshEnabled, selectionReady,
  metadataBlocked = false, copied, deviceOnly = false, pending, run,
}: MenuOptions): MenuItem[] {
  const items: MenuItem[] = []
  const disabled = !!pending || (ctx.kind === 'grid' && !selectionReady)
  const add = (command: Command, icon: MenuItem['icon'], label: string, progress = label) => {
    items.push({
      icon,
      label: pending === command ? progress : label,
      pending: pending === command,
      disabled: disabled || (metadataBlocked && exportsMetadata(command)),
      onClick: () => run(command),
    })
  }
  const addCopy = (command: CopyCommand, prompt: string) => {
    const fullFolder = command === 'copy-link' && (ctx.kind === 'tree' || filteredView)
    const icon = copied === command ? Check : fullFolder ? FolderSymlink : Link2
    add(command, icon, copied === command ? confirmation(linkKind(ctx, command), deviceOnly) : prompt, 'Copying…')
  }
  if (ctx.kind === 'tree') {
    if (refreshEnabled) add('refresh', RefreshCw, 'Refresh', 'Refreshing…')
    if (hasViewLink) addCopy('copy-view', 'Copy view link')
    // A sort-only view already links to the entire folder in the chosen order.
    if (!hasViewLink || filteredView) {
      addCopy('copy-link', filteredView ? 'Copy full folder link' : 'Copy folder link')
    }
  } else {
    const count = ctx.payload.paths.length
    if (!count) return []
    if (ctx.kind === 'grid' && count === 1 && canOpenViewer) add('view', Expand, 'Open in viewer')
    if (ctx.kind === 'grid' && count === 1 && canFindSimilar) add('similar', ScanSearch, 'Find similar')
    add('download', Download, count > 1 ? `Download ZIP (${count})` : 'Download original', 'Downloading…')
    if (ctx.kind === 'grid' && canGoToPosition) add('position', LocateFixed, 'Go to position')
    if (count === 1) {
      const gridOrder = ctx.kind === 'viewer' && previousOrder ? 'Copy image link in grid order' : null
      if (hasViewLink) addCopy('copy-view', gridOrder ?? 'Copy image link in results')
      addCopy('copy-link', filteredView ? 'Copy image link in full folder' : gridOrder ?? 'Copy image link')
    }
    if (ctx.kind === 'viewer') return items
  }
  const metadata = ctx.kind === 'tree' ? 'folder metadata'
    : ctx.payload.paths.length > 1 ? 'selection metadata' : 'metadata'
  add('csv', Table2, `Export ${metadata} (CSV)`, 'Exporting CSV…')
  add('json', Braces, `Export ${metadata} (JSON)`, 'Exporting JSON…')
  return items
}

export default function AppContextMenuItems({
  ctx, filteredView, viewLink, previousOrder, folderOrder, galleryItems, imageHeading, selectionOrder, selectedItems, itemDetailScope,
  targetBlocked, setCtx, refreshEnabled, onRefreshFolder,
  onOpenViewer, onGoToPosition, onFindSimilar, onActionStart, onActionError,
}: AppContextMenuItemsProps): JSX.Element {
  const client = useQueryClient()
  const targets = useMemo(() => {
    if (ctx.kind !== 'grid' || targetBlocked) return null
    const { paths } = ctx.payload
    // A single photo can be outside the selection. Resolve its live row
    // from the presented gallery and disable commands if it disappears.
    if (paths.length === 1) {
      const item = galleryItems.find(row => row.path === paths[0])
      return item ? [item] : null
    }
    return resolveMenuSelection(paths, selectedItems, selectionOrder)
  }, [ctx, targetBlocked, galleryItems, selectedItems, selectionOrder])
  const getEditStatus = useMemo(() => {
    if (ctx.kind === 'viewer') return () => null
    const matches = metadataScope(ctx)
    return () => pendingSidecarStatus(matches)
  }, [ctx])
  const edits = useSyncExternalStore(subscribeSyncStatus, getEditStatus, getEditStatus)
  // Keep the menu anchored when edits finish and the export commands become available.
  const [waitingOnOpen] = useState(() => edits ? ctx : null)
  const status = edits === 'blocked' ? 'Review unsaved edits.'
    : edits === 'saving' ? 'Saving edits…'
    : waitingOnOpen === ctx ? 'Metadata ready.' : undefined
  const [task, setTask] = useState<PendingAction | null>(null)
  const active = task?.ctx === ctx ? task : null
  useLayoutEffect(() => () => active?.controller.abort(), [active])
  const clipboard = useClipboardCopy()
  const link = useMemo(() => ctx.kind === 'tree'
    ? buildGalleryLink(window.location.href, ctx.payload.path, 'folder')
    : ctx.payload.paths.length === 1
      ? buildGalleryLink(window.location.href, ctx.payload.paths[0], 'image')
      : null, [ctx])
  const copyAction = clipboard.state?.key === viewLink ? 'copy-view'
    : clipboard.state?.key === link ? 'copy-link' : undefined
  const copyKind = linkKind(ctx, copyAction)
  const deviceOnly = !!clipboard.state && isDeviceOnlyLink(clipboard.state.key)
  const fallback = copyAction && clipboard.state?.status === 'failed'
    ? <ClipboardFallback
        label={LINK_LABEL[copyKind]}
        text={clipboard.state.key}
        recovery={deviceOnly ? 'Copy the selected link for this device only. To share, use Lenslet’s network address.' : undefined}
      />
    : null

  const closeMenu = () => {
    active?.controller.abort()
    setCtx(null)
  }

  const runPending = async (command: Command, execute: (signal: AbortSignal) => Promise<void>) => {
    const controller = new AbortController()
    setTask({ ctx, command, controller })
    try {
      await execute(controller.signal)
    } finally {
      if (!controller.signal.aborted) setCtx(null)
    }
  }

  const downloadSelection = async (items: Pick<BrowseItemPayload, 'path'>[], signal: AbortSignal) => {
    const error = await downloadOriginals(items, signal)
    if (!error || (signal.aborted && !error.columnChanged)) return
    const { failure } = error
    if (error.columnChanged) {
      return onActionError?.('Download stopped', isImageColumnError(failure) ? failure : 'The image column changed.')
    }
    onActionError?.('Download failed', downloadError(failure, items.length))
  }

  const run = async (command: Command) => {
    if (active || clipboard.copying || (exportsMetadata(command) && (targetBlocked || getEditStatus()))) return
    if (command === 'copy-link' || command === 'copy-view') {
      const address = command === 'copy-view' ? viewLink : link
      if (address) await clipboard.copy(address)
      return
    }
    if (command === 'position') {
      closeMenu()
      return onGoToPosition?.()
    }
    if (command === 'download') {
      const files = ctx.kind === 'viewer' ? [{ path: ctx.payload.paths[0] }] : targets
      if (!files || targetBlocked) return
      onActionStart?.()
      return runPending(command, signal => downloadSelection(files, signal))
    }
    if (ctx.kind === 'viewer') return
    if (ctx.kind === 'grid') {
      if (!targets || command === 'refresh') return
      onActionStart?.()
      closeMenu()
      if (command === 'view') return onOpenViewer?.(targets[0].path)
      if (command === 'similar') return onFindSimilar?.(targets[0].path)
      try {
        exportSelectionMetadata(targets, command, { client, scope: itemDetailScope })
      } catch (error) {
        onActionError?.('Couldn’t export selection metadata', actionError(error))
      }
      return
    }

    if (command === 'view' || command === 'similar') return
    onActionStart?.()
    return runPending(command, async (signal) => {
      try {
        if (command === 'refresh') await onRefreshFolder(ctx.payload.path)
        else await exportFolderMetadata(ctx.payload.path, folderOrder, command, signal)
      } catch (error) {
        const action = command === 'refresh' ? 'Refresh folder failed' : 'Couldn’t export folder metadata'
        if (!signal.aborted) onActionError?.(action, actionError(error))
      }
    })
  }

  const copied = clipboard.state?.status === 'copied' ? copyAction : undefined
  return (
    <>
      <ContextMenu
        anchor={ctx.anchor}
        label={fallback ? 'Copy link' : ctx.kind === 'tree' ? 'Folder actions' : 'Image actions'}
        heading={ctx.kind === 'tree' ? ctx.payload.clippedLabel : imageHeading}
        fallback={fallback}
        items={buildMenuItems({
          ctx, filteredView, hasViewLink: !!viewLink, previousOrder, canOpenViewer: !!onOpenViewer,
          canFindSimilar: !!onFindSimilar, canGoToPosition: !!onGoToPosition, refreshEnabled,
          selectionReady: !!targets, metadataBlocked: targetBlocked || !!edits, copied, deviceOnly,
          pending: clipboard.copying ? copyAction : active?.command, run,
        })}
        status={status}
        busy={!!active || clipboard.copying}
        onDismiss={closeMenu}
      />
      <span className="sr-only" role="status">{copied ? confirmation(copyKind, deviceOnly) : ''}</span>
    </>
  )
}
