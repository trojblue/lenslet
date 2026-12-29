import { paintedRowStart } from './virtualGridSession'

// Firefox can collapse a spacer above 17.89M pixels to zero. Keep the
// native height below that even at 500% zoom. Rows keep their real offsets.
export const MAX_GRID_HEIGHT = 3_200_000
const MARGIN = 4096

type Strip = {
  extra: number
  origin: number
  top: number
  anchor: number
  changed: () => void
}

// Only oversized grids need a translation. Media preparation, keyboard
// navigation and history all read the same coordinates from the element.
const strips = new WeakMap<HTMLElement, Strip>()

export function gridOrigin(grid: HTMLElement | null) {
  return grid ? strips.get(grid)?.origin ?? 0 : 0
}

function moveOrigin(strip: Strip, origin: number) {
  const next = paintedRowStart(origin)
  if (strip.origin === next) return
  strip.origin = next
  strip.changed()
}

// A scrollbar drag can cross many pages in one event. Smaller wheel,
// touch and keyboard movements stay one-to-one inside the current strip.
function originAt(grid: HTMLElement, strip: Strip, top: number) {
  if (Math.abs(top - strip.top) <= MARGIN) return strip.origin
  const end = grid.scrollHeight - grid.clientHeight
  return top <= 1 ? 0 : top >= end - 1 ? strip.extra : strip.extra * top / end
}

export function gridScrollTop(grid: HTMLElement) {
  const strip = strips.get(grid)
  const top = grid.scrollTop
  // A keyboard action can precede dispatch of the native scroll event.
  return strip ? top + paintedRowStart(originAt(grid, strip, top)) : top
}

// Use the same fraction of the loaded range, leaving room to continue
// scrolling locally in either direction.
function place(grid: HTMLElement, strip: Strip, requested: number) {
  const end = grid.scrollHeight - grid.clientHeight
  const total = end + strip.extra
  const top = Math.max(0, Math.min(total, requested))
  const reserve = MARGIN * 2
  const proportional = top * strip.extra / total
  const origin = top < reserve ? 0 : total - top < reserve ? strip.extra
    : Math.max(top - end + reserve, Math.min(top - reserve, proportional))
  moveOrigin(strip, origin)
  grid.scrollTop = top - strip.origin
  strip.anchor = strip.top = grid.scrollTop
}

export function setGridScrollTop(grid: HTMLElement, top: number) {
  const strip = strips.get(grid)
  const local = top - (strip?.origin ?? 0)
  if (strip && (local < MARGIN || local > MAX_GRID_HEIGHT - MARGIN || Math.abs(local - strip.top) > MARGIN)) {
    place(grid, strip, top)
  } else {
    grid.scrollTop = local
  }
}

export function observeGridScroll(grid: HTMLElement, top: number, scrolling: boolean) {
  const strip = strips.get(grid)
  if (!strip) return top
  const origin = originAt(grid, strip, top)
  if (origin !== strip.origin) {
    moveOrigin(strip, origin)
    strip.anchor = top
  }
  strip.top = top
  // Recenter at the edges, or after a long fling has come to rest.
  if ((!scrolling && Math.abs(top - strip.anchor) > MARGIN)
      || (top < MARGIN && strip.origin > 0)
      || (top > MAX_GRID_HEIGHT - MARGIN && strip.origin < strip.extra)) {
    place(grid, strip, top + strip.origin)
  }
  return strip.top + strip.origin
}

export function setGridExtent(grid: HTMLElement, height: number, changed: () => void) {
  const extra = Math.max(0, Math.ceil(height) - MAX_GRID_HEIGHT)
  const previous = strips.get(grid)
  if (extra === (previous?.extra ?? 0)) return

  // Adding pages changes the size of the scrollbar thumb. Preserve the
  // exact logical offset when entering, extending or leaving a tall grid.
  const top = gridScrollTop(grid)
  if (!extra) {
    strips.delete(grid)
    grid.scrollTop = top
    changed()
    return
  }
  const strip = { origin: previous?.origin ?? 0, top, anchor: top, extra, changed }
  strips.set(grid, strip)
  place(grid, strip, top)
}
