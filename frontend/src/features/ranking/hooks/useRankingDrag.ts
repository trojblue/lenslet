import { useCallback, useState, type MutableRefObject } from 'react'
import {
  MouseSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type DndContextProps,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from '@dnd-kit/core'
import { getEventCoordinates } from '@dnd-kit/utilities'
import type { RankingBoardState } from '../model/board'
import {
  UNRANKED_CONTAINER_ID,
  findContainerForImage,
  itemsForContainer,
  parseContainerId,
  rankIndexForContainerId,
  type RankingContainerId,
} from '../model/containers'
import type { InstanceSession } from '../model/session'
import type { RankingInstance } from '../types'
import type { MoveRankOptions } from './useRankingSession'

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
  currentInstance: RankingInstance | null
  currentSession: InstanceSession | null
  moveCurrentImageToRank: (
    imageId: string,
    rankIndex: number | null,
    options?: MoveRankOptions,
  ) => void
  selectCurrentImage: (imageId: string) => void
  sessionsRef: MutableRefObject<Record<string, InstanceSession>>
}

export function useRankingDrag({
  currentInstance,
  currentSession,
  moveCurrentImageToRank,
  selectCurrentImage,
  sessionsRef,
}: UseRankingDragParams) {
  const [activeDragImageId, setActiveDragImageId] = useState<string | null>(null)
  const [dragOverContainerId, setDragOverContainerId] = useState<RankingContainerId | null>(null)
  const clearDragState = useCallback(() => {
    setDragOverContainerId(null)
    setActiveDragImageId(null)
  }, [])

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 240, tolerance: 6 } }),
  )

  const resolveContainerId = useCallback(
    (board: RankingBoardState, rawId: string | null): RankingContainerId | null => {
      if (!rawId) return null
      const parsedContainer = parseContainerId(rawId, board.rankColumns.length)
      if (parsedContainer) return parsedContainer
      return findContainerForImage(board, rawId)
    },
    [],
  )

  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      if (!currentSession) return
      const activeId = String(event.active.id)
      if (!findContainerForImage(currentSession.board, activeId)) return
      setActiveDragImageId(activeId)
      selectCurrentImage(activeId)
    },
    [currentSession, selectCurrentImage],
  )

  const handleDragOver = useCallback(
    (event: DragOverEvent) => {
      if (!currentInstance) return
      const current = sessionsRef.current[currentInstance.instance_id]
      if (!current) return
      const overId = event.over ? String(event.over.id) : null
      setDragOverContainerId(resolveContainerId(current.board, overId))
    },
    [currentInstance, resolveContainerId, sessionsRef],
  )

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      if (!currentInstance) {
        clearDragState()
        return
      }
      const current = sessionsRef.current[currentInstance.instance_id]
      clearDragState()
      if (!current || !event.over) return

      const activeId = String(event.active.id)
      const overId = String(event.over.id)
      const board = current.board
      const activeContainerId = resolveContainerId(board, activeId)
      const overContainerId = resolveContainerId(board, overId)
      if (!activeContainerId || !overContainerId) return

      const activeItems = itemsForContainer(board, activeContainerId)
      const activeIndex = activeItems.indexOf(activeId)
      if (activeIndex < 0) return

      const overItems = itemsForContainer(board, overContainerId)
      if (
        activeContainerId === overContainerId &&
        overId === overContainerId &&
        activeIndex === activeItems.length - 1
      ) {
        return
      }
      let targetInsertIndex: number
      if (overId === overContainerId) {
        targetInsertIndex = overItems.length
      } else {
        const overIndex = overItems.indexOf(overId)
        if (overIndex < 0) return
        if (activeContainerId === overContainerId) {
          if (activeIndex === overIndex) return
          targetInsertIndex = overIndex
        } else {
          // The dragged thumbnail can be much larger than its destination.
          // Decide before/after from the pointer, independent of the grab offset.
          const start = getEventCoordinates(event.activatorEvent)
          const rect = event.over.rect
          const after = start && (overContainerId === UNRANKED_CONTAINER_ID
            ? start.x + event.delta.x > rect.left + rect.width / 2
            : start.y + event.delta.y > rect.top + rect.height / 2)
          targetInsertIndex = overIndex + (after ? 1 : 0)
        }
      }

      moveCurrentImageToRank(activeId, rankIndexForContainerId(overContainerId), {
        targetInsertIndex,
      })
    },
    [clearDragState, currentInstance, moveCurrentImageToRank, resolveContainerId, sessionsRef],
  )

  return {
    activeDragImageId,
    clearDragState,
    dragOverContainerId,
    handleDragEnd,
    handleDragOver,
    handleDragStart,
    sensors,
  }
}
