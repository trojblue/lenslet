import type { RefObject } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useRailItemFocus } from './StatusBar'

export const nearest = { block: 'nearest', inline: 'nearest' } as const

export function revealFocusedButton(rail: HTMLElement) {
  const focused = document.activeElement
  if (focused?.matches('button:focus-visible') && rail.contains(focused)) focused.scrollIntoView(nearest)
}

type Bounds = Pick<DOMRect, 'left' | 'right'>

// Leave room for each visible arrow. Round within one pixel because scroll
// positions can be fractional while clientWidth and scrollWidth are integers.
export function railWindow(
  view: Bounds, offset: number, maxOffset: number, step: number, items: Bounds[],
) {
  const start = offset > 1
  const end = maxOffset - offset > 1
  const edges = start && end ? 'both' : start ? 'start' : end ? 'end' : null
  const left = view.left + (start ? step : 0) - 1
  const right = view.right - (end ? step : 0) + 1
  const sides = items.map(item => item.left < left ? 'start' : item.right > right ? 'end' : null)
  // While swiping between wide chips, keep both fragments until a whole one fits.
  if (!sides.includes(null)) sides.fill(null)
  return { edges, sides }
}

// Scroll events and ResizeObserver callbacks run immediately before paint.
// Update both arrows in the same pass as the labels they expose.
function measure(rail: HTMLElement) {
  const maxOffset = rail.scrollWidth - rail.clientWidth
  const items = maxOffset <= 1 ? [] : [...rail.querySelectorAll<HTMLElement>(
    '.filter-chip, .gallery-range > *, .gallery-notice, .gallery-similarity, :scope > .gallery-tool',
  )]
  const { edges, sides } = railWindow(
    rail.getBoundingClientRect(), rail.scrollLeft, maxOffset, parseFloat(getComputedStyle(rail).scrollPaddingLeft),
    items.map(item => item.getBoundingClientRect()),
  )
  for (const button of rail.parentElement?.querySelectorAll<HTMLButtonElement>('[data-rail-step]') ?? []) {
    const available = edges === 'both' || edges === button.dataset.railStep
    if (!available && document.activeElement === button) rail.focus({ preventScroll: true })
    button.toggleAttribute('data-available', available)
  }
  if (!edges) {
    rail.querySelectorAll('[data-rail-clipped]').forEach(child => child.removeAttribute('data-rail-clipped'))
    return
  }
  // A sliced threshold or an isolated × can be mistaken for another filter.
  // Clip the fragment without removing the button from the keyboard sequence.
  items.forEach((item, i) => {
    const side = sides[i]
    if (item.dataset.railClipped === (side ?? undefined)) return
    if (side) item.dataset.railClipped = side
    else delete item.dataset.railClipped
  })
}

function scrollRail(event: WheelEvent) {
  if (event.ctrlKey || event.metaKey || event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return
  const rail = event.currentTarget as HTMLElement
  if (rail.clientWidth >= rail.scrollWidth) return
  const unit = event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? rail.clientWidth
    : event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1
  event.preventDefault()
  rail.scrollLeft += event.deltaY * unit
}

export function observeGalleryRail(rail: HTMLElement) {
  const update = () => measure(rail)
  const observer = new ResizeObserver(() => {
    revealFocusedButton(rail)
    update()
  })
  update()
  observer.observe(rail)
  for (const child of rail.children) observer.observe(child)
  rail.addEventListener('scroll', update)
  rail.addEventListener('wheel', scrollRail, { passive: false })
  return () => {
    observer.disconnect()
    rail.removeEventListener('scroll', update)
    rail.removeEventListener('wheel', scrollRail)
  }
}

function moveRail(rail: HTMLElement, previous: boolean) {
  const items = rail.querySelectorAll(previous ? '[data-rail-clipped=start]' : '[data-rail-clipped=end]')
  const target = items[previous ? items.length - 1 : 0]
  if (target) target.scrollIntoView({ block: 'nearest', inline: previous ? 'end' : 'start' })
  else rail.scrollLeft = previous ? 0 : rail.scrollWidth
  measure(rail)
}

export function RailStep({ rail, previous = false }: { rail: RefObject<HTMLElement>; previous?: boolean }) {
  const ref = useRailItemFocus<HTMLButtonElement>()
  const label = previous ? 'Scroll controls left' : 'Scroll controls right'
  const Icon = previous ? ChevronLeft : ChevronRight
  return (
    <button type="button" className="gallery-rail-step" data-rail-step={previous ? 'start' : 'end'}
      ref={ref} aria-label={label} title={label} data-scroll-toggle={label}
      onClick={() => rail.current && moveRail(rail.current, previous)}>
      <Icon size={18} aria-hidden />
    </button>
  )
}
