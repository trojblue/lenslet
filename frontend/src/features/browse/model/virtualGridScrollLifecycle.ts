import type { MutableRefObject } from 'react'

// Reveal only the obscured edge. For a row taller than the viewport, keep
// the visible portion in place until the user moves to a different row.
export function getRowScrollTop(
  scrollTop: number,
  viewportHeight: number,
  rowTop: number,
  rowHeight: number,
): number {
  const rowBottom = rowTop + rowHeight
  const viewportBottom = scrollTop + viewportHeight
  if (rowTop >= scrollTop && rowBottom > viewportBottom) {
    return Math.min(rowTop, rowBottom - viewportHeight)
  }
  if (rowTop < scrollTop && rowBottom <= viewportBottom) {
    return Math.max(rowTop, rowBottom - viewportHeight)
  }
  return scrollTop
}

export function cancelPendingScrollAnimationFrame(
  frameRef: MutableRefObject<number | null>,
  cancelFrame: (frameId: number) => void,
): void {
  if (frameRef.current === null) return
  try {
    cancelFrame(frameRef.current)
  } finally {
    frameRef.current = null
  }
}
