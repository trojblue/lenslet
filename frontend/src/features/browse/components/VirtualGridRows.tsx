import React, { type CSSProperties, type Key } from 'react'
import type { ImageLabel } from '../../../lib/imageLabels'
import type { BrowseItemPayload } from '../../../lib/types'
import { ThumbnailPriorityContext } from '../hooks/useThumbnailResource'
import { rowThumbnailPriority, type VisibleRowRange } from '../model/virtualGridPrefetch'
import { thumbnailSize } from '../model/thumbnailSize'
import { paintedRowStart } from '../model/virtualGridSession'
import { createGridTabStop } from '../model/gridFocus'
import type { VirtualGridLayout } from '../model/virtualGridLayout'
import GalleryCell, { type CaptionOrder, type CellActions } from './GalleryCell'

type VirtualGridVirtualRow = {
  key: Key
  index: number
  start: number
}

type VirtualGridRowItem = {
  originalIndex: number
  displayW: number
  displayH: number
  fit?: 'contain'
}

type VirtualGridRowsProps = CellActions & {
  origin: number
  imageLabel: ImageLabel
  virtualRows: readonly VirtualGridVirtualRow[]
  layout: VirtualGridLayout
  items: readonly BrowseItemPayload[]
  gap: number
  visibleRange: VisibleRowRange | null
  suppressSelectionHighlight: boolean
  tabStopPath: string | null
  demandPath: string | null
  menuPath?: string
  selectedSet: ReadonlySet<string>
  selectionOrderByPath: ReadonlyMap<string, number>
  recentlyUpdated?: ReadonlyMap<string, string>
  highlight?: string
  pauseThumbnails: boolean
  multiSelectMode: boolean
  captionOrder: CaptionOrder
  showMagnifier?: boolean
}

function getRowItems({
  layout,
  items,
  rowIndex,
}: {
  layout: VirtualGridLayout
  items: readonly BrowseItemPayload[]
  rowIndex: number
}): {
  items: VirtualGridRowItem[]
  height?: number
  imageHeight?: number
} | null {
  if (layout.mode === 'adaptive') {
    const row = layout.rows[rowIndex]
    if (!row) return null
    return {
      items: row.items,
      height: row.height,
      imageHeight: row.imageH,
    }
  }

  const start = rowIndex * layout.columns
  return {
    items: items.slice(start, start + layout.columns).map((_, index) => ({
      originalIndex: start + index,
      displayW: layout.cellW,
      displayH: layout.mediaH,
    })),
  }
}

function getRowLayoutStyle({
  layout,
  rowStart,
  rowHeight,
  gap,
}: {
  layout: VirtualGridLayout
  rowStart: number
  rowHeight?: number
  gap: number
}): {
  className: string
  style: CSSProperties
} {
  if (layout.mode === 'adaptive') {
    return {
      className: 'absolute top-0 left-0 right-0 w-full will-change-transform',
      style: {
        height: rowHeight,
        transform: `translate3d(0, ${rowStart}px, 0)`,
        display: 'flex',
        gap,
        paddingBottom: gap,
      },
    }
  }

  return {
    className: 'absolute top-0 left-0 right-0 w-full grid will-change-transform',
    style: {
      transform: `translate3d(0, ${rowStart}px, 0)`,
      gridTemplateColumns: `repeat(${layout.columns}, minmax(0, 1fr))`,
      gap,
      paddingBottom: gap,
    },
  }
}

export default function VirtualGridRows({
  origin,
  imageLabel,
  virtualRows,
  layout,
  items,
  gap,
  visibleRange,
  suppressSelectionHighlight,
  tabStopPath,
  demandPath,
  menuPath,
  selectedSet,
  selectionOrderByPath,
  recentlyUpdated,
  highlight,
  pauseThumbnails,
  multiSelectMode,
  captionOrder,
  showMagnifier = true,
  ...handlers
}: VirtualGridRowsProps): JSX.Element {
  // Scrolling only changes a few cells. Their handlers must still see the
  // latest committed selection, permissions, and viewer targets.
  const actions = React.useRef(handlers)
  React.useLayoutEffect(() => { actions.current = handlers })

  const [tabStop] = React.useState(createGridTabStop)
  const pixelRatio = globalThis.devicePixelRatio || 1

  return (
    <>
      {virtualRows.map((row) => {
        const rowData = getRowItems({ layout, items, rowIndex: row.index })
        if (!rowData) return null
        const visible = visibleRange != null
          && row.index >= visibleRange.startIndex && row.index <= visibleRange.endIndex
        const rowPriority = rowThumbnailPriority(row.index, visibleRange, !suppressSelectionHighlight)

        const { className, style } = getRowLayoutStyle({
          layout,
          // Translating a composited row by a fraction of a device pixel
          // blurs both photo and caption. Keep the virtual heights exact.
          rowStart: paintedRowStart(row.start) - origin,
          rowHeight: rowData.height,
          gap,
        })
        return (
          <div
            key={row.key}
            className={className}
            role="row"
            aria-rowindex={row.index + 1}
            data-adaptive-image-height={rowData.imageHeight}
            style={style}
          >
            <ThumbnailPriorityContext.Provider value={rowPriority}>
              {rowData.items.map(({ originalIndex, displayW, displayH, fit }) => {
                // Geometry belongs to the order. Labels and annotations stay live.
                const item = items[originalIndex]
                const selected = selectedSet.has(item.path)
                const isVisuallySelected = !suppressSelectionHighlight && selected
                // A viewer can return outside the viewport. Ordinary keyboard
                // focus only takes priority once its row enters the window.
                const target = (suppressSelectionHighlight || visible) && demandPath === item.path
                const selectionOrder = isVisuallySelected && selectedSet.size > 1
                  ? selectionOrderByPath.get(item.path) ?? null : null
                return (
                  <GalleryCell
                    key={item.path}
                    item={item}
                    label={imageLabel(item.path)}
                    displayW={displayW}
                    displayH={displayH}
                    size={thumbnailSize(item, displayW, displayH, fit, pixelRatio)}
                    fit={fit}
                    adaptive={layout.mode === 'adaptive'}
                    selected={isVisuallySelected}
                    menuOpen={menuPath === item.path}
                    selectionOrder={selectionOrder}
                    recentUpdateKey={recentlyUpdated?.get(item.path) ?? null}
                    tabStop={tabStopPath === item.path ? tabStop : undefined}
                    pauseThumbnails={pauseThumbnails}
                    demandThumbnail={target}
                    highlight={highlight}
                    multiSelectMode={multiSelectMode}
                    captionOrder={captionOrder}
                    showMagnifier={showMagnifier}
                    actions={actions}
                  />
                )
              })}
            </ThumbnailPriorityContext.Provider>
          </div>
        )
      })}
    </>
  )
}
