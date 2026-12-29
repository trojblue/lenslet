import { useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'
import type { SidebarResize } from '../layout/useSidebars'

type SidebarPaneProps = {
  title: string
  side: 'left' | 'right'
  temporary: boolean
  resize: SidebarResize | null
  onClose: () => void
  children: ReactNode
}

function SidebarSeparator({ title, side, resize }: Pick<SidebarPaneProps, 'title' | 'side'> & {
  resize: SidebarResize
}) {
  const drag = useRef<{ id: number; x: number; width: number } | null>(null)
  const direction = side === 'left' ? 1 : -1
  const label = `Resize ${title.toLowerCase()}`
  return (
    <hr
      className={`sidebar-resize-handle sidebar-resize-handle-${side}`}
      role="separator"
      tabIndex={0}
      title={label}
      aria-label={label}
      aria-controls={`sidebar-${side}`}
      aria-orientation="vertical"
      aria-valuemin={resize.minWidth}
      aria-valuemax={resize.maxWidth}
      aria-valuenow={resize.width}
      aria-valuetext={`${resize.width} pixels`}
      onKeyDown={event => {
        if (drag.current || event.altKey || event.ctrlKey || event.metaKey) return
        const step = direction * 24
        const keys: Record<string, number> = {
          ArrowLeft: resize.width - step, ArrowRight: resize.width + step,
          Home: resize.minWidth, End: resize.maxWidth,
        }
        if (!(event.key in keys)) return
        event.preventDefault()
        event.stopPropagation()
        resize.commit(keys[event.key])
      }}
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary || drag.current) return
        event.preventDefault()
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { id: event.pointerId, x: event.clientX, width: resize.width }
      }}
      onPointerMove={event => {
        const start = drag.current
        if (start?.id !== event.pointerId) return
        resize.preview(start.width + direction * (event.clientX - start.x))
      }}
      onPointerUp={event => {
        const start = drag.current
        if (start?.id !== event.pointerId) return
        drag.current = null
        resize.commit(start.width + direction * (event.clientX - start.x))
      }}
      onLostPointerCapture={event => {
        if (drag.current?.id !== event.pointerId) return
        drag.current = null
        resize.cancel()
      }}
    />
  )
}

/** The same subtree stays mounted when a docked sidebar moves over the grid. */
export function SidebarPane({ title, side, temporary, resize, onClose, children }: SidebarPaneProps): JSX.Element {
  const separator = !temporary && resize && <SidebarSeparator title={title} side={side} resize={resize} />
  return (
    <div
      id={`sidebar-${side}`}
      role={temporary ? 'dialog' : 'complementary'}
      aria-label={title}
      className="sidebar-pane"
      data-side={side}
      data-temporary={temporary}
    >
      {side === 'right' && separator}
      {/* Removing the heading first lets the browser clamp the tool's
          scroll position before it can be saved. Hide it with the pane. */}
      <div className="sidebar-heading">
        <h2>{title}</h2>
        <button
          type="button"
          className="btn btn-icon btn-ghost sidebar-close"
          data-dismiss-overlay
          onClick={onClose}
          aria-label={`Close ${title.toLowerCase()}`}
        >
          <X size={20} aria-hidden />
        </button>
      </div>
      {children}
      {side === 'left' && separator}
    </div>
  )
}
