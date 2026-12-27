import { useRef } from 'react'
import { usePrepaintEffect } from '../model/facetPresentation'

// The new row may not exist yet while its field values are loading. Follow
// the edit when the row lands, unless the user has moved on in the meantime.
export function useTermFocus(kind: 'numeric' | 'categorical', count: number, active: boolean) {
  const group = useRef<HTMLDivElement>(null)
  const target = useRef<{ index: number; from: Element | null } | null>(null)
  usePrepaintEffect(() => {
    const move = target.current
    target.current = null
    if (!move || !active || !group.current) return
    const removed = !move.from?.isConnected && document.activeElement === document.body
    if (!removed && document.activeElement !== move.from) return

    // Removal leaves the next term at the same index or the last one just
    // before it. Only an empty group returns to its Add button.
    const index = Math.min(move.index, count - 1)
    const selector = index < 0 ? 'button' : `[data-derived-${kind}-key="${index}"] button`
    const field = group.current.querySelector<HTMLButtonElement>(selector)
    if (!field) return
    field.focus({ preventScroll: true })
    const row = field.closest('.derived-term') ?? field
    row.scrollIntoView({ block: 'nearest' })
  }, [active, count, kind])

  return {
    group,
    focusAfterEdit(index: number) {
      target.current = { index, from: document.activeElement }
    },
  }
}
