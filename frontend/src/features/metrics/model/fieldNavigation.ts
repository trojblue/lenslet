// Native focus scrolling can center the input and leave only the following
// field's name visible. Reveal the whole group, including its selector.
export function revealFocusedField(target: EventTarget | null): void {
  if (!(target instanceof HTMLElement) || !target.matches(':focus-visible')) return
  target.closest('[data-metric-card-host], [data-categorical-card], [data-virtual-field-list]')
    ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}

export function fieldKeyboardTarget(
  key: string,
  currentIndex: number,
  count: number,
  pageSize: number,
): number | null {
  if (count <= 0) return null
  const lastIndex = count - 1
  if (key === 'Home') return 0
  if (key === 'End') return lastIndex
  if (key === 'ArrowDown') return Math.min(lastIndex, currentIndex + 1)
  if (key === 'ArrowUp') return Math.max(0, currentIndex - 1)
  if (key === 'PageDown') return Math.min(lastIndex, currentIndex + Math.max(1, pageSize))
  if (key === 'PageUp') return Math.max(0, currentIndex - Math.max(1, pageSize))
  return null
}
