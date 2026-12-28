import { useLayoutEffect } from 'react'
import { useLatestRef } from './useLatestRef'

// Keep Escape local to the active gesture or request. Returning false
// lets another control that has taken focus handle the key instead.
export function useEscapeCancel(active: boolean, cancel: () => void | false) {
  const latest = useLatestRef(cancel)
  useLayoutEffect(() => {
    if (!active) return
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return
      if (latest.current() === false) return
      event.preventDefault()
      event.stopPropagation()
    }
    window.addEventListener('keydown', escape, true)
    return () => window.removeEventListener('keydown', escape, true)
  }, [active, latest])
}
