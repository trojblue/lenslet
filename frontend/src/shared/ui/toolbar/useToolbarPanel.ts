import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import {
  MENU_VIEWPORT_MARGIN_PX,
  getDropdownPanelPosition,
  getVisibleViewportBounds,
  subscribeVisibleViewportChanges,
  type MenuAlign,
} from '../../../lib/menuPosition'

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

interface PanelOptions {
  open: boolean
  onClose: () => void
  width: number
  align?: MenuAlign
  gap?: number
  maxHeight?: number
  focus: 'panel' | 'first-button'
}

/** Place and focus a toolbar dialog before its first visible frame. */
export function useToolbarPanel({ open, onClose, width, align, gap, maxHeight = Infinity, focus }: PanelOptions) {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<CSSProperties | null>(null)
  const updatePosition = useCallback(() => {
    const anchor = triggerRef.current
    const panel = panelRef.current
    if (!anchor || !panel) return
    const viewport = getVisibleViewportBounds()
    const panelWidth = Math.min(width, Math.max(1, viewport.width - 2 * MENU_VIEWPORT_MARGIN_PX))
    const height = Math.min(maxHeight, panel.scrollHeight + panel.offsetHeight - panel.clientHeight)
    const { x: left, y, side, availableHeight } = getDropdownPanelPosition({
      anchorRect: anchor.getBoundingClientRect(),
      menuSize: { width: panelWidth, height },
      viewport,
      align,
      sideOffset: gap,
    })
    const limit = Math.min(maxHeight, availableHeight)
    // Pin the edge next to the trigger. An editor can gain a row before
    // a resize observer runs, even when it opens above a phone drawer.
    const top = side === 'below' ? y : undefined
    const bottom = side === 'above' ? `calc(100% - ${y + Math.min(height, limit)}px)` : undefined
    setPosition((prev) => (
      prev?.left === left && prev.top === top && prev.bottom === bottom
        && prev.width === panelWidth && prev.maxHeight === limit
        ? prev : { left, top, bottom, width: panelWidth, maxHeight: limit }
    ))
  }, [align, gap, maxHeight, width])

  useIsomorphicLayoutEffect(() => {
    if (open) updatePosition()
    else setPosition(null)
  }, [open, position?.width, updatePosition])

  useEffect(() => {
    if (!open) return
    return subscribeVisibleViewportChanges(updatePosition)
  }, [open, updatePosition])

  const visible = open && position !== null
  useIsomorphicLayoutEffect(() => {
    if (!visible) return
    const target = focus === 'panel' ? panelRef.current : panelRef.current?.querySelector<HTMLButtonElement>('button:enabled')
    target?.focus({ preventScroll: true })
  }, [focus, visible])

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'Tab' || !event.shiftKey || event.defaultPrevented) return
    const panel = event.currentTarget
    // A picker can return focus to the first button during this same Tab.
    const first = panel.querySelector('button:enabled')
    if (event.target !== panel && event.target !== first && document.activeElement !== first) return
    // The trigger is inside the dismiss boundary, so focusin alone won't close the panel.
    event.preventDefault()
    onClose()
    triggerRef.current?.focus({ preventScroll: true })
  }

  const panelStyle: CSSProperties = {
    position: 'fixed',
    visibility: visible ? 'visible' : 'hidden',
    minWidth: 0,
    width,
    ...position,
  }
  return { triggerRef, panelProps: { ref: panelRef, style: panelStyle, onKeyDown } }
}
