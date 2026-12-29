import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { BrowseFolderPayload, ContextMenuAnchor, OpenFolderActions } from '../../lib/types'
import { ChevronRight, Ellipsis, Folder, FolderOpen } from 'lucide-react'
import FolderName from './FolderName'
import { useFolderTreeKeyboardNav } from './hooks/useFolderTreeKeyboardNav'
import { folderAncestors, useFolderTreeRows, type TreeRoot, type TreeRow, type TreeFolder, type TreeStatus } from './hooks/useFolderTreeRows'
import { useFolderTreeWindow } from './hooks/useFolderTreeWindow'

interface FolderTreeProps {
  active?: boolean
  current: string
  roots: TreeRoot[]
  data?: BrowseFolderPayload
  initialRootCount?: number
  onOpen: (path: string) => void
  onPullRefresh?: () => Promise<void> | void
  onOpenActions?: OpenFolderActions
  menuPath?: string
  className?: string
}

const PULL_REFRESH_THRESHOLD = 64
const MAX_PULL_DISTANCE = 120
const compactTotal = new Intl.NumberFormat('en', { notation: 'compact', maximumSignificantDigits: 3 })
const usePrepaint = typeof window === 'undefined' ? useEffect : useLayoutEffect

export default function FolderTree({
  active = true,
  current,
  roots,
  data,
  initialRootCount,
  onOpen,
  onPullRefresh,
  onOpenActions,
  menuPath,
  className,
}: FolderTreeProps) {
  const [expanded, setExpanded] = useState(() => new Map(folderAncestors(current).map(path => [path, true])))
  const rows = useFolderTreeRows(active, roots, current, expanded, data)
  // The boot total is available before first paint, including on deep links.
  // Keep room for three digits without resizing when child counts arrive.
  const smallCollection = initialRootCount != null && initialRootCount < 1000
  const toggle = (path: string) => setExpanded(previous => new Map(previous).set(path, !previous.get(path)))
  const [isPullRefreshing, setIsPullRefreshing] = useState(false)
  const [pullDistance, setPullDistance] = useState(0)
  const pullStartYRef = useRef<number | null>(null)
  const isPullingRef = useRef(false)
  const resetPullState = useCallback(() => {
    setPullDistance(0)
    pullStartYRef.current = null
    isPullingRef.current = false
  }, [])

  usePrepaint(() => {
    const ancestorPaths = folderAncestors(current)
    setExpanded((prev) => {
      if (ancestorPaths.every(path => prev.get(path))) return prev
      const next = new Map(prev)
      for (const path of ancestorPaths) next.set(path, true)
      return next
    })
  }, [current])

  const handlePullRefresh = useCallback(async () => {
    if (!onPullRefresh || isPullRefreshing) return
    setIsPullRefreshing(true)
    try {
      await onPullRefresh()
    } catch (err) {
      console.error('Failed to refresh folders:', err)
    } finally {
      setIsPullRefreshing(false)
      setPullDistance(0)
    }
  }, [onPullRefresh, isPullRefreshing])

  const handleTouchStart = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    if (!onPullRefresh || isPullRefreshing) return
    if (e.touches.length !== 1) return resetPullState()
    if (e.currentTarget.scrollTop > 0) return
    pullStartYRef.current = e.touches[0].clientY
    isPullingRef.current = false
  }, [onPullRefresh, isPullRefreshing, resetPullState])

  const handleTouchMove = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    if (!onPullRefresh || isPullRefreshing) return
    if (e.touches.length !== 1) return resetPullState()
    const startY = pullStartYRef.current
    if (startY == null) return
    if (e.currentTarget.scrollTop > 0) {
      resetPullState()
      return
    }
    const delta = e.touches[0].clientY - startY
    if (delta <= 0) {
      if (isPullingRef.current) setPullDistance(0)
      return
    }
    if (!isPullingRef.current && delta < 8) return
    isPullingRef.current = true
    setPullDistance(Math.min(MAX_PULL_DISTANCE, delta * 0.55))
  }, [isPullRefreshing, onPullRefresh, resetPullState])

  const handleTouchEnd = useCallback(() => {
    if (!onPullRefresh || isPullRefreshing) {
      resetPullState()
      return
    }
    const shouldRefresh = isPullingRef.current && pullDistance >= PULL_REFRESH_THRESHOLD
    pullStartYRef.current = null
    isPullingRef.current = false
    if (shouldRefresh) {
      void handlePullRefresh()
      return
    }
    setPullDistance(0)
  }, [handlePullRefresh, isPullRefreshing, onPullRefresh, pullDistance, resetPullState])

  const containerClass = className ?? 'h-full overflow-auto bg-panel scrollbar-thin'
  const stableContainerClass = `${containerClass} folder-tree-scroll`
  const treeContainerClass = onPullRefresh ? `${stableContainerClass} overscroll-y-contain` : stableContainerClass
  const showPullIndicator = !!onPullRefresh && (isPullRefreshing || pullDistance > 0)
  const pullReady = pullDistance >= PULL_REFRESH_THRESHOLD
  const pullIndicatorHeight = isPullRefreshing ? 28 : Math.min(44, pullDistance)

  return (
    <div
      className={treeContainerClass}
      data-small-collection={smallCollection || undefined}
      onTouchStart={onPullRefresh ? handleTouchStart : undefined}
      onTouchMove={onPullRefresh ? handleTouchMove : undefined}
      onTouchEnd={onPullRefresh ? handleTouchEnd : undefined}
      onTouchCancel={onPullRefresh ? resetPullState : undefined}
    >
      {showPullIndicator && (
        <div
          className="flex items-end justify-center text-[11px] text-muted select-none transition-[height,opacity] duration-150"
          style={{ height: pullIndicatorHeight, opacity: isPullRefreshing || pullDistance > 8 ? 1 : 0.65 }}
          aria-live="polite"
        >
          {isPullRefreshing ? 'Refreshing…' : (pullReady ? 'Release to refresh' : 'Pull to refresh')}
        </div>
      )}
      <TreeList
        active={active}
        current={current}
        rows={rows}
        onOpen={onOpen}
        onToggle={toggle}
        onOpenActions={onOpenActions}
        menuPath={menuPath}
      />
    </div>
  )
}

type TreeActions = Pick<FolderTreeProps, 'onOpen' | 'onOpenActions' | 'menuPath'> & {
  onToggle: (path: string) => void
}

type TreeListProps = TreeActions & {
  rows: TreeRow[]
  active: boolean
  current: string
}

function TreeList({ rows, current, active, ...actions }: TreeListProps) {
  const { focusedPath, ...keyboard } = useFolderTreeKeyboardNav(rows)
  const { tree, entry, selected, virtualizer } = useFolderTreeWindow(rows, current, actions.menuPath ?? focusedPath, active)

  function renderItem(index: number, style?: React.CSSProperties) {
    const row = rows[index]
    if (row.kind === 'status') return <BranchStatus key={'status:' + row.path} row={row} index={index} style={style} />
    return (
      <FolderItem
        {...actions}
        key={row.path}
        item={row}
        index={index}
        selected={selected === index}
        entry={entry === index}
        style={style}
      />
    )
  }

  return (
    <div
      ref={tree}
      className="folder-tree"
      role="tree"
      aria-label="Folders"
      {...keyboard}
      style={virtualizer ? { height: virtualizer.getTotalSize() } : undefined}
    >
      {virtualizer ? virtualizer.getVirtualItems().map(item => renderItem(item.index, {
        position: 'absolute', top: item.start, insetInline: 'var(--tree-gutter)',
      })) : rows.map((_, index) => renderItem(index))}
    </div>
  )
}

interface BranchStatusProps {
  row: TreeStatus
  index: number
  style?: React.CSSProperties
}

function BranchStatus({ row, index, style }: BranchStatusProps) {
  const retry = (event: React.MouseEvent<HTMLButtonElement>) => {
    const parent = event.currentTarget.parentElement?.previousElementSibling
    if (parent instanceof HTMLElement) parent.focus({ preventScroll: true })
    row.retry()
  }

  return (
    <div
      className={`tree-child-state ${row.failed ? 'text-danger' : 'text-muted'}`}
      style={{ ...style, paddingLeft: `min(${20 + row.depth * 10}px, 16%)` }}
      data-index={index}
      role="treeitem"
      aria-level={row.depth + 2}
      aria-posinset={1}
      aria-setsize={-1}
      aria-disabled={!row.failed}
    >
      <span role={row.failed ? 'alert' : 'status'}>
        {row.failed ? 'Couldn’t load folders' : 'Loading folders…'}
      </span>
      {row.failed && <button type="button" className="btn btn-sm" onClick={retry}>Retry</button>}
    </div>
  )
}

type FolderItemProps = TreeActions & {
  item: TreeFolder
  index: number
  selected: boolean
  entry: boolean
  style?: React.CSSProperties
}

function FolderItem({
  item, index, selected, entry, style, onOpen, onToggle, onOpenActions, menuPath,
}: FolderItemProps) {
  const { path, label, count, expanded } = item
  const total = count?.toLocaleString()
  const compact = count != null && count >= 100_000 ? compactTotal.format(count) : undefined
  const countLabel = count == null ? undefined : `${total} ${count === 1 ? 'item' : 'items'}`
  const LeafIcon = selected ? FolderOpen : Folder

  const toggle = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    event.currentTarget.parentElement?.focus({ preventScroll: true })
    onToggle(path)
  }

  const openActions = (source: HTMLElement, anchor: ContextMenuAnchor) => {
    const parts = source.closest('.tree-row')?.querySelectorAll<HTMLElement>('.folder-name span:not(.sr-only)')
    const clipped = parts && Array.from(parts).some(part => part.scrollWidth > part.clientWidth)
    onOpenActions?.(path, anchor, clipped ? label : undefined)
  }

  return (
    <div
      className="tree-row"
      data-path={path}
      data-index={index}
      data-short-count={(count != null && count < 1000) || undefined}
      role="treeitem"
      aria-label={countLabel ? `${label} ${compact ?? countLabel}` : label}
      aria-description={compact ? countLabel : undefined}
      aria-level={item.depth + 1}
      aria-posinset={item.position}
      aria-setsize={item.siblings.length}
      aria-expanded={expanded}
      aria-selected={selected}
      aria-current={selected ? 'location' : undefined}
      aria-keyshortcuts={onOpenActions ? 'Shift+F10' : undefined}
      tabIndex={entry ? 0 : -1}
      style={{ ...style, '--tree-depth': item.depth } as React.CSSProperties}
      onClick={() => onOpen(path)}
      onContextMenu={(event) => {
        event.preventDefault()
        event.stopPropagation()
        event.currentTarget.focus({ preventScroll: true })
        openActions(event.currentTarget, { x: event.clientX, y: event.clientY })
      }}
    >
      <button
        type="button"
        className="tree-expand-btn touch-manipulation"
        onClick={toggle}
        tabIndex={-1}
        aria-label={expanded === undefined ? `No subfolders in ${label}` : `${expanded ? 'Collapse' : 'Expand'} ${label}`}
        aria-expanded={expanded}
        disabled={expanded === undefined}
      >
        {expanded === undefined
          ? <LeafIcon size={15} strokeWidth={1.6} aria-hidden />
          : <ChevronRight className="disclosure-arrow" size={15} aria-hidden />}
      </button>
      <FolderName name={label} siblings={item.siblings} />{' '}
      <span
        className="tree-row-count"
        data-pending={count == null}
        title={countLabel}
        aria-hidden
      >
        {compact ?? total}
      </span>
      {onOpenActions ? (
        <button
          type="button"
          className="tree-row-action-btn touch-manipulation"
          aria-label={`Open actions for ${label}`}
          aria-haspopup="menu"
          aria-expanded={menuPath === path}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation()
            openActions(event.currentTarget, { trigger: event.currentTarget })
          }}
          tabIndex={entry ? 0 : -1}
        >
          <Ellipsis size={15} aria-hidden />
        </button>
      ) : (
        <span className="tree-row-action-btn tree-row-action-placeholder" aria-hidden="true" />
      )}
    </div>
  )
}
