import { useState } from 'react'
import {
  MouseSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DndContextProps,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type Modifier,
} from '@dnd-kit/core'
import { getEventCoordinates } from '@dnd-kit/utilities'
import type { RankingBoardState } from '../model/board'
import {
  dropIndex,
  findContainerForImage,
  itemsForContainer,
  parseContainerId,
  rankIndexForContainerId,
  type RankingContainerId,
} from '../model/containers'
import type { MoveRankOptions } from './useRankingSession'

// Keep the photo clear of both the fingertip and the rank under it. An
// enlarged tray thumbnail can otherwise cover several entire rank columns.
const previewSize = 72
const positionPreview: Modifier = ({ activatorEvent, transform }) => {
  const start = activatorEvent && getEventCoordinates(activatorEvent)
  if (!start) return transform
  const x = start.x + transform.x
  const y = start.y + transform.y
  const gap = activatorEvent.type === 'touchstart' ? 32 : 14
  return {
    ...transform,
    x: Math.max(4, Math.min(x - previewSize / 2, window.innerWidth - previewSize - 4)),
    y: Math.max(4, y - previewSize - gap),
  }
}
const overlay = {
  modifiers: [positionPreview],
  style: { top: 0, left: 0, width: previewSize, height: previewSize, pointerEvents: 'none' as const },
  dropAnimation: null,
}

function destinationName(over: DragOverEvent['over']) {
  const id = over?.data.current?.containerId as RankingContainerId | undefined
  if (!id) return null
  const index = rankIndexForContainerId(id)
  return index == null ? 'unassigned images' : `rank ${index + 1}`
}

// dnd-kit defaults announce internal, zero-based column IDs.
export const rankingDragAccessibility: DndContextProps['accessibility'] = {
  screenReaderInstructions: { draggable: 'Select an image, then choose a rank.' },
  announcements: {
    onDragStart: ({ active }) => `Moving ${active.data.current?.label}.`,
    onDragOver: ({ over }) => {
      const name = destinationName(over)
      return name ? `Over ${name}.` : undefined
    },
    onDragEnd: ({ active, over }) => {
      const name = destinationName(over)
      return name ? `Dropped ${active.data.current?.label} in ${name}.` : 'Move canceled.'
    },
    onDragCancel: () => 'Move canceled.',
  },
}

type UseRankingDragParams = {
  board: RankingBoardState
  moveCurrentImageToRank: (
    imageId: string,
    rankIndex: number | null,
    options?: MoveRankOptions,
  ) => void
  selectCurrentImage: (imageId: string) => void
}

export function useRankingDrag({
  board,
  moveCurrentImageToRank,
  selectCurrentImage,
}: UseRankingDragParams) {
  const [activeDragImageId, setActiveDragImageId] = useState<string | null>(null)
  const [dragOverContainerId, setDragOverContainerId] = useState<RankingContainerId | null>(null)

  function clearDragState() {
    setDragOverContainerId(null)
    setActiveDragImageId(null)
  }

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 240, tolerance: 6 } }),
  )

  // Hidden ranks can overlap the tray and vice versa. Hit-test the visible
  // panel, then use dnd-kit's original slots as the cards slide aside.
  const targets: CollisionDetection = ({ active, pointerCoordinates: point, droppableRects }) => {
    if (!point) return []
    const hit = document.elementFromPoint(point.x, point.y)
    const column = hit?.closest<HTMLElement>('[data-ranking-container]')
    const containerId = parseContainerId(column?.dataset.rankingContainer ?? '', board.rankColumns.length)
    if (!containerId) return []

    const items = itemsForContainer(board, containerId)
    const targetInsertIndex = hit?.closest('.ranking-column-cards')
      ? dropIndex(containerId, items, String(active.id), point, droppableRects)
      : items.length
    const id = items[targetInsertIndex] ?? containerId
    return [{ id, data: { containerId, targetInsertIndex } }]
  }

  function handleDragStart({ active }: DragStartEvent) {
    const id = String(active.id)
    if (!findContainerForImage(board, id)) return
    setActiveDragImageId(id)
    selectCurrentImage(id)
  }

  function handleDragOver({ over }: DragOverEvent) {
    setDragOverContainerId(over?.data.current?.containerId ?? null)
  }

  function handleDragEnd({ active, collisions }: DragEndEvent) {
    clearDragState()
    // Commit the same slot used for the preview. Event delta includes
    // auto-scroll, so adding it to the starting pointer can miss the slot.
    const drop = collisions?.[0]?.data
    if (!drop) return
    moveCurrentImageToRank(String(active.id), rankIndexForContainerId(drop.containerId), {
      targetInsertIndex: drop.targetInsertIndex,
    })
  }

  return {
    activeDragImageId,
    // Scroll at a panel edge. Crossing the divider should not scroll the
    // source list, which dnd-kit otherwise uses when there is no target.
    autoScroll: { enabled: !!dragOverContainerId, threshold: { x: 0.08, y: 0.08 }, interval: 20 },
    clearDragState,
    dragOverContainerId,
    handleDragEnd,
    handleDragOver,
    handleDragStart,
    overlay,
    sensors,
    targets,
  }
}
