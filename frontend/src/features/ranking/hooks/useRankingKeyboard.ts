import { useLayoutEffect, type FocusEvent } from 'react'
import { selectNeighborImage, type RankingBoardState } from '../model/board'
import { getBoardKeyAction, shouldIgnoreRankingHotkey } from '../model/keyboard'

type BoardKeys = {
  getBoard: () => RankingBoardState
  blocked: boolean
  assign: (rank: number) => void
  undo: () => boolean
  open: (id: string) => void
  select: (id: string) => void
  goNext: () => void
  goPrev: () => void
}

// Browsers can leave a partly visible button clipped when tabbing into it.
export function revealRankOnFocus({ currentTarget }: FocusEvent<HTMLButtonElement>) {
  if (currentTarget.matches(':focus-visible')) {
    currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
}

export function useRankingKeyboard({ getBoard, blocked, assign, undo, open, select, goNext, goPrev }: BoardKeys) {
  useLayoutEffect(() => {
    if (blocked) return
    const handle = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.isComposing) return
      const target = event.target instanceof HTMLElement ? event.target : null
      if (shouldIgnoreRankingHotkey(event.key, {
        isContentEditable: Boolean(target?.isContentEditable),
        tagName: target?.tagName ?? null,
        insideInteractiveControl: Boolean(target?.closest('button, a, [role="button"]')),
      })) return
      if (event.ctrlKey || event.metaKey) {
        if (!event.repeat && !event.shiftKey && event.key.toLowerCase() === 'z' && undo()) event.preventDefault()
        return
      }
      const board = getBoard()
      const action = getBoardKeyAction(event.key, board.rankColumns.length)
      if (action.type === 'none') return
      event.preventDefault()
      if (action.type === 'select-neighbor') {
        const id = selectNeighborImage(board, action.direction)
        if (id) select(id)
        return
      }
      if (event.repeat) return
      if (action.type === 'instance-nav') {
        if (action.direction === 'prev') goPrev()
        else goNext()
      } else if (action.type === 'assign-rank') {
        assign(action.rankIndex)
      } else if (action.type === 'fullscreen-open' && board.selectedImageId) {
        open(board.selectedImageId)
      }
    }
    window.addEventListener('keydown', handle)
    return () => window.removeEventListener('keydown', handle)
  }, [assign, blocked, getBoard, goNext, goPrev, open, select, undo])
}
