import { toggleSelectedPath } from '../../../lib/mobileSelection'

type RangeGesture = 'replace' | 'add' | 'addWithArrows'

export type GridRange = {
  /** Toggling a photo off can still anchor the next range there. */
  anchor: string
  /** Keep earlier picks while a Ctrl/Cmd+Shift keyboard range grows or shrinks. */
  beforeArrows?: readonly string[]
}

type RangeInput = {
  items: readonly { path: string }[]
  pathToIndex: ReadonlyMap<string, number>
  selected: readonly string[]
  range?: GridRange
  from: string
  to: string
  gesture: RangeGesture
}

export type GridGesture = {
  source: 'click' | 'move' | 'space'
  shift?: boolean
  additive?: boolean
}

// Select mode separates focus from the ordered picks. Moving alone must
// also leave the last toggle in place as the anchor for either kind of range.
export function gridSelectionChange(
  input: Omit<RangeInput, 'gesture'> & GridGesture & { multiSelectMode: boolean },
) {
  const { source, shift, additive, multiSelectMode, selected, to } = input
  if (shift) {
    const gesture = !additive ? 'replace' : source === 'click' ? 'add' : 'addWithArrows'
    return selectGridRange({ ...input, gesture })
  }
  if (source === 'move' && multiSelectMode) return null
  const toggle = source === 'space' || (source === 'click' && (multiSelectMode || additive))
  return { paths: toggle ? toggleSelectedPath(selected, to) : [to], range: { anchor: to } }
}

export function selectGridRange({ items, pathToIndex, selected, range, from, to, gesture }: RangeInput) {
  // A keyboard range can still start at the focused photo when a sort
  // moves every previous pick beyond the current page.
  const anchor = range && pathToIndex.has(range.anchor) ? range.anchor : from
  const start = pathToIndex.get(anchor)
  const end = pathToIndex.get(to)
  // When a sort moves the anchor outside the loaded pages, a contiguous
  // range is unknown. Start here without dropping any additive picks.
  const local = start !== undefined && end !== undefined
  const paths = local
    ? items.slice(Math.min(start, end), Math.max(start, end) + 1).map(item => item.path)
    : [to]
  const beforeArrows = gesture === 'addWithArrows'
    ? (local && anchor === range?.anchor ? range.beforeArrows : undefined) ?? selected
    : undefined
  return {
    paths: gesture === 'replace' ? paths : Array.from(new Set([...(beforeArrows ?? selected), ...paths])),
    range: { anchor: local ? anchor : to, beforeArrows },
  }
}
