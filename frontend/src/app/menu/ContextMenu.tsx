import { usePopoverDismiss } from '../../shared/hooks/usePopoverDismiss'
import { useLatestRef } from '../../shared/hooks/useLatestRef'
import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import {
  clampMenuPosition,
  getDropdownPanelPosition,
  getVisibleViewportBounds,
  MENU_VIEWPORT_MARGIN_PX,
  subscribeVisibleViewportChanges,
} from '../../lib/menuPosition'
import type { ContextMenuAnchor } from '../../lib/types'

export interface MenuItem {
  label: string
  icon?: React.ReactNode
  danger?: boolean
  disabled?: boolean
  pending?: boolean
  onClick: () => void
}

interface ContextMenuProps {
  anchor: ContextMenuAnchor
  items: MenuItem[]
  label: string
  heading?: string
  status?: string
  fallback?: React.ReactNode
  busy?: boolean
  onDismiss: () => void
}

export default function ContextMenu({ anchor, items, label, heading, status, busy, fallback, onDismiss }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null)
  const trigger = 'trigger' in anchor ? anchor.trigger : null
  const triggerRef = useLatestRef(trigger)
  const headingId = useId()
  const statusId = useId()
  const hasFocusableItems = items.some((item) => !item.disabled || item.pending)
  const showFallback = Boolean(fallback)
  const dismissIfDetached = useLatestRef(busy || showFallback ? null : onDismiss)
  const [position, setPosition] = useState<{ x: number; y: number; width: number; maxHeight: number }>()
  const ready = !!position
  const handleItemClick = useCallback((item: MenuItem, event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    if (item.disabled) return
    event.currentTarget.focus({ preventScroll: true })
    item.onClick()
  }, [])

  const updatePosition = useCallback(() => {
    const menuEl = menuRef.current
    if (!menuEl) return
    const viewport = getVisibleViewportBounds()
    const menuWidth = Math.min(
      showFallback || heading ? 296 : 240,
      Math.max(0, viewport.width - (2 * MENU_VIEWPORT_MARGIN_PX)),
    )
    const menuHeight = menuEl.scrollHeight + menuEl.offsetHeight - menuEl.clientHeight
    // Context clicks stay at the pointer. A button can move with the pane
    // and needs space above or below it for the commands.
    const { x, y, availableHeight: maxHeight } = 'trigger' in anchor
      ? getDropdownPanelPosition({
          anchorRect: anchor.trigger.getBoundingClientRect(),
          menuSize: { width: menuWidth, height: menuHeight },
          viewport,
        })
      : {
          ...clampMenuPosition({ ...anchor, menuWidth, menuHeight, viewport }),
          availableHeight: Math.max(0, viewport.height - 2 * MENU_VIEWPORT_MARGIN_PX),
        }
    setPosition((prev) => (
      prev?.x === x && prev.y === y && prev.width === menuWidth && prev.maxHeight === maxHeight
        ? prev
        : { x, y, width: menuWidth, maxHeight }
    ))
  }, [anchor, showFallback, heading])

  usePopoverDismiss(true, menuRef, onDismiss, triggerRef)

  // A pane can move the opener without resizing it. Measure after layout
  // and again when a heading wraps at the clamped width.
  useLayoutEffect(updatePosition, [updatePosition, items, position?.width])
  useLayoutEffect(() => {
    if (!menuRef.current) return
    const observer = new ResizeObserver(updatePosition)
    observer.observe(menuRef.current)
    return () => observer.disconnect()
  }, [updatePosition])

  useLayoutEffect(() => {
    if (!ready || !menuRef.current) return
    // Safari leaves focus elsewhere after a pointer press. A keyboard
    // shortcut from a tree row should still return to that row.
    const focused = document.activeElement
    const origin = trigger && focused !== trigger.parentElement ? trigger : focused
    const menu = menuRef.current
    // Don't leave commands beside an unrelated row after scrolling.
    // Pending exports and manual copies must survive a scroll.
    let visible = true
    let observer: IntersectionObserver | undefined
    if (trigger) {
      observer = new IntersectionObserver(([entry]) => {
        visible = entry.isIntersecting
        if (!visible && menu.isConnected) dismissIfDetached.current?.()
      })
      observer.observe(trigger)
    }
    return () => {
      observer?.disconnect()
      if (visible && triggerRef.current === trigger && origin instanceof HTMLElement && origin.isConnected &&
        (menu.contains(document.activeElement) || document.activeElement === document.body)) {
        origin.focus({ preventScroll: true })
      }
    }
  }, [ready, trigger, triggerRef, dismissIfDetached])

  // Keep the pending command focusable. A second Enter after completion must
  // never activate an unrelated first command such as Download or Refresh.
  useLayoutEffect(() => {
    const menu = menuRef.current
    if (!ready || !menu) return
    const first = menu.querySelector<HTMLElement>(showFallback ? 'textarea' : 'button:not(:disabled)')
    const target = first ?? menu
    target.focus({ preventScroll: true })
  }, [ready, anchor, hasFocusableItems, showFallback])

  const handleKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab') {
      onDismiss()
      return
    }
    const commands = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
    const count = commands.length
    if (!count) return
    const index = commands.indexOf(document.activeElement as HTMLButtonElement)
    const target = event.key === 'Home' ? 0
      : event.key === 'End' ? count - 1
      : event.key === 'ArrowDown' ? (index + 1) % count
      : event.key === 'ArrowUp' ? (index + count - 1) % count
      : null
    if (target == null) return
    event.preventDefault()
    commands[target].focus()
  }

  useEffect(() => {
    return subscribeVisibleViewportChanges(updatePosition)
  }, [updatePosition])

  return (
    <div
      ref={menuRef}
      className="dropdown-panel context-menu-panel"
      aria-label={label}
      aria-describedby={[heading && headingId, status && !showFallback && statusId].filter(Boolean).join(' ') || undefined}
      aria-busy={busy}
      tabIndex={-1}
      onKeyDown={showFallback ? undefined : handleKey}
      role={showFallback ? 'dialog' : 'menu'}
      style={{
        position: 'fixed',
        maxHeight: position?.maxHeight,
        left: position?.x,
        top: position?.y,
        width: position?.width,
        visibility: ready ? 'visible' : 'hidden',
      }}
      onClick={(e) => e.stopPropagation()}
    >
      {heading && <div id={headingId} className="context-menu-heading" dir="auto">{heading}</div>}
      {showFallback ? (
        <div className="context-menu-fallback">
          {fallback}
          <button className="btn btn-sm" type="button" onClick={onDismiss} data-dismiss-overlay>Close</button>
        </div>
      ) : items.map((item, idx) => (
        <button
          key={idx}
          className={`dropdown-item w-full ${item.danger ? 'text-danger hover:text-danger' : ''}`}
          type="button"
          tabIndex={-1}
          role="menuitem"
          aria-disabled={item.disabled}
          disabled={item.disabled && !item.pending}
          onClick={(e) => handleItemClick(item, e)}
        >
          {item.icon && <span className="shrink-0">{item.icon}</span>}
          <span className="context-menu-label" title={item.label}>{item.label}</span>
        </button>
      ))}
      {!showFallback && status && <div id={statusId} role="status" className="context-menu-status">{status}</div>}
    </div>
  )
}
