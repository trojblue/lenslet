import { useLayoutEffect, useRef, type MouseEvent as ReactMouseEvent } from 'react'

function isControl(target: EventTarget): boolean {
  return target instanceof Element && !!target.closest(
    'button, a, input, select, textarea, [role="button"], .media-filename, .media-error-overlay, .compare-divider-hit',
  )
}

export function useCloseOnDoubleClick(onClose: () => void, afterGesture: () => boolean) {
  const startedHere = useRef(false)

  useLayoutEffect(() => {
    // An external control such as Review can disappear between clicks on
    // an already open viewer. Discard any earlier click on the image first.
    function resetSequence(event: MouseEvent) {
      if (event.detail === 1) startedHere.current = false
    }
    window.addEventListener('click', resetSequence, true)
    return () => window.removeEventListener('click', resetSequence, true)
  }, [])

  function onClickCapture(event: ReactMouseEvent) {
    if (isControl(event.target)) return
    if (!afterGesture()) {
      if (event.detail === 1) startedHere.current = true
      return
    }
    event.preventDefault()
    event.stopPropagation()
  }

  function onDoubleClick(event: ReactMouseEvent) {
    if (isControl(event.target)) return
    event.preventDefault()
    event.stopPropagation()
    if (startedHere.current && !afterGesture()) onClose()
    startedHere.current = false
  }

  return { onClickCapture, onDoubleClick }
}
