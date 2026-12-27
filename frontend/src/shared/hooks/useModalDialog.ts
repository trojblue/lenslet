import { useLayoutEffect, useRef } from 'react'

export function useModalDialog(dismissOutside = false) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const element = dialog.current
    if (!element) return
    if (dismissOutside) element.setAttribute('closedby', 'any')
    element.querySelector('[data-initial-focus]')?.setAttribute('autofocus', '')
    element.showModal()
    return () => element.close()
  }, [dismissOutside])
  return dialog
}
