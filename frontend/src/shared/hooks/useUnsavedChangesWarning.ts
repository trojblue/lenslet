import { useLayoutEffect } from 'react'

export function useUnsavedChangesWarning(unsaved: boolean, onWarning?: () => void) {
  useLayoutEffect(() => {
    if (!unsaved) return
    function warn(event: BeforeUnloadEvent) {
      onWarning?.()
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [unsaved, onWarning])
}
