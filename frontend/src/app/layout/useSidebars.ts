import { useLayoutEffect, useState } from 'react'
import {
  RESPONSIVE_LAYOUT_CONSTANTS,
  clampSidebarDragWidth,
  resolveSidebarDragConstraint,
  type SidebarDragConstraintInput,
} from './responsiveLayoutPolicy'

export const SIDEBAR_STORAGE_KEYS = {
  left: 'leftW.shared',
  right: 'rightW',
} as const

export const DEFAULT_LEFT_SIDEBAR_WIDTH = RESPONSIVE_LAYOUT_CONSTANTS.leftContentMinWidth
const DEFAULT_RIGHT_SIDEBAR_WIDTH = RESPONSIVE_LAYOUT_CONSTANTS.rightInspectorMinUsableWidth
const OBSOLETE_LEFT_SIDEBAR_STORAGE_KEYS = [
  'leftW.folders',
  'leftW.metrics',
  'leftW.derived',
  'leftW',
] as const

type SidebarStorageKey = (typeof SIDEBAR_STORAGE_KEYS)[keyof typeof SIDEBAR_STORAGE_KEYS]

function isPositiveFiniteNumber(value: number): boolean {
  return Number.isFinite(value) && value > 0
}

function parseStoredWidth(value: string | null): number | null {
  const parsed = Number(value)
  return isPositiveFiniteNumber(parsed) ? parsed : null
}

export function readPersistedSidebarWidths(
  storage: Pick<Storage, 'getItem' | 'removeItem'>,
): {
  leftW: number | null
  rightW: number | null
} {
  const leftW = parseStoredWidth(storage.getItem(SIDEBAR_STORAGE_KEYS.left))
  const rightW = parseStoredWidth(storage.getItem(SIDEBAR_STORAGE_KEYS.right))
  for (const key of OBSOLETE_LEFT_SIDEBAR_STORAGE_KEYS) storage.removeItem(key)
  return { leftW, rightW }
}

export function persistSidebarWidth(
  storage: Pick<Storage, 'setItem'>,
  key: SidebarStorageKey,
  width: number,
): void {
  storage.setItem(key, String(width))
}

type Side = SidebarDragConstraintInput['activeSide']
type DockState = Pick<SidebarDragConstraintInput, 'viewportWidth' | 'userLeftOpen' | 'userRightOpen'>

export function getSidebarResizeRange(input: SidebarDragConstraintInput) {
  const left = input.activeSide === 'left'
  if (!(left ? input.userLeftOpen : input.userRightOpen)) return null
  const bounds = resolveSidebarDragConstraint(input)
  if (bounds.disabled || bounds.maxWidth <= bounds.minWidth) return null
  const preferred = left ? input.leftPreferredWidth : input.rightPreferredWidth
  return { ...bounds, width: clampSidebarDragWidth(preferred, bounds) }
}

function initialWidths() {
  try {
    const persisted = readPersistedSidebarWidths(window.localStorage)
    return {
      left: persisted.leftW ?? DEFAULT_LEFT_SIDEBAR_WIDTH,
      right: persisted.rightW ?? DEFAULT_RIGHT_SIDEBAR_WIDTH,
    }
  } catch {
    return { left: DEFAULT_LEFT_SIDEBAR_WIDTH, right: DEFAULT_RIGHT_SIDEBAR_WIDTH }
  }
}

export type SidebarResize = {
  width: number
  minWidth: number
  maxWidth: number
  preview: (width: number) => void
  commit: (width: number) => void
  cancel: () => void
}

export function useSidebars(dock: DockState) {
  const [preferred, setPreferred] = useState(initialWidths)
  const [drag, setDrag] = useState<{ side: Side; width: number } | null>(null)
  const leftW = drag?.side === 'left' ? drag.width : preferred.left
  const rightW = drag?.side === 'right' ? drag.width : preferred.right

  // A temporary panel or a viewport change can remove a grip during capture.
  useLayoutEffect(() => setDrag(null), [dock.viewportWidth, dock.userLeftOpen, dock.userRightOpen])

  function resize(side: Side): SidebarResize | null {
    const range = getSidebarResizeRange({
      ...dock, activeSide: side, leftPreferredWidth: leftW, rightPreferredWidth: rightW,
    })
    if (!range) return null
    return {
      ...range,
      preview(requested) {
        const width = clampSidebarDragWidth(requested, range)
        if (width !== range.width) setDrag({ side, width })
      },
      commit(requested) {
        setDrag(null)
        const width = clampSidebarDragWidth(requested, range)
        // A click at the constrained edge must not overwrite a larger saved width.
        if (width === clampSidebarDragWidth(preferred[side], range)) return
        setPreferred(current => ({ ...current, [side]: width }))
        try {
          persistSidebarWidth(window.localStorage, SIDEBAR_STORAGE_KEYS[side], width)
        } catch {}
      },
      cancel: () => setDrag(null),
    }
  }

  return { leftW, rightW, leftResize: resize('left'), rightResize: resize('right') }
}
