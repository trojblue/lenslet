const CELL_PREFIX = 'cell-'

// A keyboard move may leave the selection on a different photo. Keep its
// focus ring through virtual row changes and returns from other controls.
export const KEYBOARD_FOCUS = { preventScroll: true, focusVisible: true }

export function gridCellId(path: string): string {
  return CELL_PREFIX + encodeURIComponent(path)
}

export function gridCell(path: string): HTMLElement | null {
  return document.getElementById(gridCellId(path))
}

export function gridCellPath(cell: HTMLElement): string {
  return decodeURIComponent(cell.id.slice(CELL_PREFIX.length))
}

// When the focused row leaves a filtered result, prefer the photo that
// takes its place, then the preceding one at the end of the gallery.
export function gridNeighbors(items: readonly { path: string }[], index: number): string[] {
  return [items[index + 1], items[index - 1]].filter(Boolean).map(item => item.path)
}

// A first visit or a fast scroll can put keyboard focus ahead of decoding.
// A labeled failure has its own actions, including access to the original.
export function isGridCellPending(cell: Element | null | undefined): boolean {
  return !!cell?.querySelector('.thumb-card[aria-busy="true"]')
}

export function hasVisibleGridSelection(path: string, requireFocus = false): boolean {
  const cell = gridCell(path)
  const grid = cell?.closest<HTMLElement>('[role="grid"]')
  if (!cell || !grid) return false
  // A rating can move the focused photo beyond the current page. During
  // that refresh the gallery temporarily owns focus on the photo's behalf.
  const active = document.activeElement
  const parked = grid.dataset.parkedCell === cell.id && active === grid.closest('[data-browse-shell]')
  return (!requireFocus || active === cell || parked) && findVisibleGridCell(grid, 'selection') === cell
}

export function findVisibleGridCell(
  grid: HTMLElement, target: 'selection' | 'tab', preferredPath?: string,
): HTMLElement | undefined {
  const view = grid.getBoundingClientRect()
  const preferred = preferredPath && gridCellId(preferredPath)
  // Overscan and a trailing caption can put a mounted cell in the viewport
  // without any visible pixels. Prefer the active photo among equal matches.
  const cells = grid.querySelectorAll<HTMLElement>(
    target === 'selection' ? '[role="gridcell"][aria-selected="true"]' : '[role="gridcell"][id]',
  )
  let best: HTMLElement | undefined
  let tab: HTMLElement | undefined
  let most = 0
  for (const cell of cells) {
    const box = (cell.querySelector('.gallery-media') ?? cell).getBoundingClientRect()
    if (box.height < 1 || box.right <= view.left || box.left >= view.right) continue
    const pixels = Math.min(view.bottom, box.bottom) - Math.max(view.top, box.top)
    if (pixels < 1) continue
    // Resizing in the viewer can leave just a sliver of the original photo
    // visible. Return to a recognizable target without moving the gallery.
    const canRestore = !preferred || pixels >= Math.min(24, box.height)
    if (cell.id === preferred && canRestore) return cell
    if (target === 'tab' && cell.tabIndex === 0 && canRestore) {
      if (!preferred) return cell
      tab = cell
    }
    const fraction = pixels / box.height
    if (fraction > most || (fraction === most && cell.tabIndex === 0)) {
      most = fraction
      best = cell
    }
  }
  return tab ?? best
}

// A new page can adjust virtual row offsets more than once in layout
// effects. Read the final visible rows before paint, while focus is still
// parked on the gallery. A newer focus choice always wins.
export function restoreGridFocusAfterLayout(grid: HTMLElement, preferSelection: boolean) {
  const owner = document.activeElement
  queueMicrotask(() => {
    if (!grid.isConnected || document.activeElement !== owner || grid.closest('[inert]')) return
    const selected = preferSelection ? findVisibleGridCell(grid, 'selection') : null
    const target = selected ?? findVisibleGridCell(grid, 'tab') ?? grid
    // A replacement photo has no selection highlight to identify it.
    target.focus(target.ariaSelected === 'false' ? KEYBOARD_FOCUS : { preventScroll: true })
  })
}

const CELL_CONTROLS = [
  '[data-grid-action]', '.grid-item-preview-hotspot',
  '.media-error-overlay-thumb button', '.media-error-overlay-thumb .media-error-message',
]

function canRestoreFocus(cell: HTMLElement): boolean {
  const grid = cell.closest<HTMLElement>('[role="grid"]')
  return !!grid && cell.tabIndex === 0 && !cell.closest('[inert]') && findVisibleGridCell(grid, 'tab') === cell
}

function focusWithin(cell: HTMLElement, selector?: string) {
  const control = selector ? cell.querySelector<HTMLElement>(selector) : null
  const target = control && control.tabIndex === 0 && control.getClientRects().length ? control : cell
  target.focus({ preventScroll: true })
}

// A resize or a prepended page can move the tab stop into a new row. Keep
// the photo and the specific control together, including across rapid resizes.
export function createGridTabStop() {
  let current: HTMLDivElement | null = null
  let revealed = false
  let waiting: { selector: string, cancel: () => void } | undefined

  function onReveal() {
    revealed = true
    if (!waiting) return
    const { selector, cancel } = waiting
    cancel()
    if (current && document.activeElement === current && canRestoreFocus(current)) focusWithin(current, selector)
  }

  function waitForControl(cell: HTMLElement, selector: string) {
    const events = new AbortController()
    const { signal } = events
    const cancel = () => {
      events.abort()
      waiting = undefined
    }
    waiting = { selector, cancel }
    cell.addEventListener('blur', cancel, { signal })
    cell.addEventListener('pointerdown', cancel, { signal })
    // A key intended for a hidden action must not open the viewer or toggle selection.
    cell.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') event.preventDefault()
    }, { signal })
  }

  function ref(node: HTMLDivElement | null) {
    const previous = current
    current = node
    if (node || !previous) return
    revealed = false
    const active = document.activeElement
    const pending = waiting?.selector
    waiting?.cancel()
    if (!active || !previous.contains(active)) return
    const selector = pending ?? CELL_CONTROLS.find(value => active.matches(value))

    // Let the virtualizer restore the scroll anchor and attach the new row.
    queueMicrotask(() => {
      const cell = current
      if (!cell || cell.id !== previous.id || document.activeElement !== document.body || !canRestoreFocus(cell)) return
      if (!selector || revealed) return focusWithin(cell, selector)
      focusWithin(cell)
      if (document.activeElement === cell) waitForControl(cell, selector)
    })
  }

  return { ref, onReveal }
}

export type GridTabStop = ReturnType<typeof createGridTabStop>
