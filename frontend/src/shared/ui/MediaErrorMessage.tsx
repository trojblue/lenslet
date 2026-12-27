import { useLayoutEffect, useRef } from 'react'

interface Props {
  id?: string
  role?: 'status'
  className: string
  tabIndex?: number
  children: string
}

export default function MediaErrorMessage({ id, role, className, tabIndex = 0, children }: Props) {
  const ref = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const message = ref.current
    if (!message) return
    // Only clipped messages need a tab stop. Respect the gallery's roving focus.
    const measure = () => {
      message.tabIndex = message.scrollHeight > message.clientHeight ? tabIndex : -1
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(message)
    return () => observer.disconnect()
  }, [children, tabIndex])

  return (
    <span
      ref={ref}
      id={id}
      role={role}
      className={className}
      onKeyDown={(event) => {
        // Native scrolling takes precedence over moving the gallery selection.
        if (['ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', ' '].includes(event.key)) {
          event.stopPropagation()
        }
      }}
    >
      {children}
    </span>
  )
}
