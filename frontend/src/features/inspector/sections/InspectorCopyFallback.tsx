import { useLayoutEffect, useRef } from 'react'
import { usePopoverDismiss } from '../../../shared/hooks/usePopoverDismiss'
import { ClipboardFallback } from '../../../shared/ui/toolbar/clipboard'

export function InspectorCopyFallback({ text, trigger, onDismiss }: {
  text: string
  trigger: HTMLElement
  onDismiss: () => void
}) {
  const panel = useRef<HTMLDivElement>(null)
  const section = useRef<HTMLElement | null>(null)
  usePopoverDismiss(true, panel, onDismiss)
  useLayoutEffect(() => {
    section.current = trigger.closest('.inspector-section')
    panel.current?.querySelector('textarea')?.focus({ preventScroll: true })
  }, [text, trigger])

  function close() {
    onDismiss()
    // A peer may have cleared this row while the manual copy was open.
    const target = trigger.isConnected ? trigger
      : section.current?.querySelector<HTMLElement>('.inspector-section-title, .inspector-section-message')
    target?.focus()
  }

  return (
    <div className="inspector-copy-fallback">
      <div ref={panel} role="group" aria-label="Manual copy" className="dropdown-panel"
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            close()
          } else if (event.key === 'Tab' && (event.shiftKey
            ? event.target instanceof HTMLTextAreaElement
            : event.target instanceof HTMLButtonElement)) {
            // Resume at the original row, not at the top of the Inspector.
            if (event.shiftKey) event.preventDefault()
            close()
          }
        }}
      >
        <ClipboardFallback label="Inspector value" text={text} />
        <button type="button" className="btn btn-sm" onClick={close} data-dismiss-overlay>Close</button>
      </div>
    </div>
  )
}
