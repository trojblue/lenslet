import { useLayoutEffect, useRef } from 'react'

type Position = { top: number; headerHeight?: number } | { bottom: number }

// Firefox and WebKit can discard scrollTop while the mounted panel is hidden
// or moves between the drawer and the dock. Keep the user's place per scope.
export function useInspectorScroll(
  visible: boolean, scope: string | null, presentedPath: string | null, viewerOpen: boolean,
) {
  const panel = useRef<HTMLDivElement>(null)
  const position = useRef<Position>({ top: 0 })
  const restorePanel = useRef<() => void>()
  useLayoutEffect(() => { position.current = { top: 0 } }, [scope])

  useLayoutEffect(() => {
    const node = panel.current
    if (!node || !visible) return
    const padding = parseFloat(getComputedStyle(node).scrollPaddingBottom) || 0
    // In a drawer the title sticks independently of the preview. The first
    // section marks the end of both layouts, even after reordering sections.
    const detailsTop = () => node.querySelector<HTMLElement>('.inspector-section')?.offsetTop
    let width = node.clientWidth
    let height = node.clientHeight
    let restored: number | undefined
    const resized = () => width !== node.clientWidth || height !== node.clientHeight
    const restore = () => {
      // A review action or editor can already own the scroll destination.
      if (node.contains(document.activeElement)) return
      const saved = position.current
      if ('bottom' in saved) {
        node.scrollTop = node.scrollHeight - height - saved.bottom
      } else {
        // Keep the same detail in view when the gallery preview gives way
        // to the viewer's compact filename or returns.
        const headerHeight = detailsTop()
        const delta = saved.headerHeight && headerHeight ? headerHeight - saved.headerHeight : 0
        node.scrollTop = saved.top + delta
      }
      restored = node.scrollTop
    }
    const remember = () => {
      // A resize may clamp the old offset and dispatch scroll before layout.
      if (node.hidden || resized() || node.scrollTop === restored) return
      restored = undefined
      const top = Math.max(0, node.scrollTop)
      const bottom = Math.max(0, node.scrollHeight - height - top)
      position.current = top && bottom <= padding + 1
        ? { bottom }
        : { top, headerHeight: top ? detailsTop() : undefined }
    }

    restorePanel.current = restore
    const observer = new ResizeObserver(() => {
      if (!resized()) return
      width = node.clientWidth
      height = node.clientHeight
      restore()
    })
    observer.observe(node)
    node.addEventListener('scroll', remember)
    return () => {
      restorePanel.current = undefined
      observer.disconnect()
      node.removeEventListener('scroll', remember)
    }
  }, [visible, scope])

  // WebKit can clamp the offset again as the retained rows are replaced.
  useLayoutEffect(() => { restorePanel.current?.() }, [visible, scope, presentedPath, viewerOpen])

  return panel
}
