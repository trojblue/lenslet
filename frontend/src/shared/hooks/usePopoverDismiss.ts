import { useEffect, type RefObject } from 'react'
import { useLatestRef } from './useLatestRef'

/** Escape returns focus to the trigger. A click or Tab elsewhere keeps its own target. */
export function usePopoverDismiss(
  open: boolean,
  root: RefObject<HTMLElement>,
  close: () => void,
  portal?: RefObject<HTMLElement>,
): void {
  const closeRef = useLatestRef(close)
  useEffect(() => {
    if (!open) return
    const outside = (event: Event) => {
      const target = event.target
      if (!(target instanceof Node) || root.current?.contains(target) || portal?.current?.contains(target)) return
      closeRef.current()
    }
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      event.stopPropagation()
      closeRef.current()
      root.current?.querySelector<HTMLElement>('button[aria-haspopup]')?.focus({ preventScroll: true })
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    document.addEventListener('keydown', keydown)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
      document.removeEventListener('keydown', keydown)
    }
  }, [open, root, portal, closeRef])
}
