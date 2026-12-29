import { useCallback, useLayoutEffect, useRef, useState } from 'react'

/** Protect both a temporarily disabled editor and one removed by a peer edit. */
export function holdEditorKey(event: KeyboardEvent | React.KeyboardEvent) {
  if (event.key === 'Tab') return
  event.stopPropagation()
  // Native Select All and Undo can also move the disabled caret.
  const modified = event.ctrlKey || event.metaKey
  if (!event.altKey && (!modified || /^(a|s|y|z|Enter)$/i.test(event.key))) event.preventDefault()
}

export function useEditorInterruption(visible: boolean) {
  const [interrupted, setInterrupted] = useState(false)
  const onEditorRemoved = useCallback(() => setInterrupted(true), [])
  const notice = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!interrupted) return
    // A peer can remove the edited photo from a filter. Keep the next
    // typed digit or Backspace out of the gallery, even with picks left.
    if (document.activeElement === document.body) notice.current?.focus({ preventScroll: true })
    if (!visible || document.activeElement !== notice.current) setInterrupted(false)
  }, [interrupted, visible])

  const editNotice = interrupted && visible && (
    <div
      ref={notice}
      className="inspector-edit-notice"
      role="status"
      tabIndex={-1}
      onBlur={() => setInterrupted(false)}
      onKeyDown={event => {
        const exit = event.key === 'Escape' && !event.nativeEvent.isComposing && event.keyCode !== 229
        // A temporary Inspector already owns Escape and restores its opener.
        if (exit && event.currentTarget.closest('[data-temporary="true"]')) return
        holdEditorKey(event)
        if (exit) event.currentTarget.blur()
      }}
    >
      <span>Selection changed</span>
      <span><kbd>Esc</kbd> to browse</span>
    </div>
  )

  return { onEditorRemoved, editNotice }
}
