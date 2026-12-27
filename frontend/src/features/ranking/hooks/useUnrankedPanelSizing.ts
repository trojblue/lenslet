import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react'
import {
  clampUnrankedHeightPx, RANKING_MIN_UNRANKED_HEIGHT_PX, RANKING_SPLITTER_HEIGHT_PX, THUMB_STEP, trayLayout,
} from '../model/layout'

const HEIGHT_KEY = 'lenslet.ranking.unranked_height_px.v1'
const THUMB_KEY = 'lenslet.ranking.unranked_thumb_size_px.v1'

function readPreference(key: string): number | null {
  try {
    const value = Number(window.localStorage.getItem(key))
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : null
  } catch {
    return null
  }
}

function savePreference(key: string, value: number) {
  try {
    window.localStorage.setItem(key, String(value))
  } catch {
    // Layout remains available in memory when storage is unavailable.
  }
}

export function useUnrankedPanelSizing(
  workspace: RefObject<HTMLDivElement>,
  imageCount: number,
  draggable: boolean,
) {
  const [heightPreference, setHeightPreference] = useState(() => readPreference(HEIGHT_KEY))
  const [thumbPreference, setThumbPreference] = useState(() => readPreference(THUMB_KEY))
  const [size, setSize] = useState({ width: 0, height: 0, fixedTray: 0 })
  const tray = useRef<HTMLDivElement>(null)
  const drag = useRef<{ y: number; height: number } | null>(null)
  const [resizing, setResizing] = useState(false)

  useLayoutEffect(() => {
    const element = workspace.current
    if (!element) return
    const measure = () => {
      const fixed = getComputedStyle(element).getPropertyValue('--rank-fixed-split')
      const fixedTray = fixed ? tray.current?.clientHeight ?? 0 : 0
      const width = element.clientWidth
      const height = element.clientHeight
      setSize((previous) => (
        previous.width === width && previous.height === height && previous.fixedTray === fixedTray
          ? previous
          : { width, height, fixedTray }
      ))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    if (tray.current) observer.observe(tray.current)
    return () => observer.disconnect()
  }, [workspace])

  useLayoutEffect(() => {
    // A focused card or rank can move several rows when the grid reflows.
    workspace.current?.querySelector('button:focus-visible')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [workspace, size])

  const { minThumb, maxThumb, thumb, columns, height, maxHeight } =
    trayLayout(size, imageCount, heightPreference, thumbPreference)

  function resize(requested: number) {
    const next = clampUnrankedHeightPx(requested, size.height)
    setHeightPreference(next)
    savePreference(HEIGHT_KEY, next)
  }

  function onKeyDown(event: KeyboardEvent) {
    const next: Record<string, number> = {
      ArrowUp: height - 24, ArrowDown: height + 24, Home: RANKING_MIN_UNRANKED_HEIGHT_PX, End: maxHeight,
    }
    if (!(event.key in next)) return
    event.preventDefault()
    resize(next[event.key])
  }

  const separator = {
    role: 'separator',
    tabIndex: 0,
    'aria-label': 'Resize unassigned panel',
    'aria-valuenow': height,
    'aria-valuemin': Math.min(RANKING_MIN_UNRANKED_HEIGHT_PX, maxHeight),
    'aria-valuemax': maxHeight,
    'aria-valuetext': `${height} pixels`,
    onKeyDown,
    onPointerDown(event: PointerEvent<HTMLElement>) {
      if (!draggable || event.button !== 0 || !event.isPrimary) return
      event.currentTarget.setPointerCapture(event.pointerId)
      drag.current = { y: event.clientY, height }
      setResizing(true)
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      if (!drag.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return
      resize(drag.current.height + event.clientY - drag.current.y)
    },
    onLostPointerCapture() {
      drag.current = null
      setResizing(false)
    },
  }

  const slider = {
    min: minThumb,
    max: maxThumb,
    step: THUMB_STEP,
    disabled: minThumb === maxThumb,
    value: thumb,
    'aria-valuetext': `${thumb} pixels`,
    onChange(event: React.ChangeEvent<HTMLInputElement>) {
      const value = event.currentTarget.valueAsNumber
      setThumbPreference(value)
      savePreference(THUMB_KEY, value)
    },
  }

  return { size, tray, thumb, columns, height, separator, slider, resizing, splitterHeight: RANKING_SPLITTER_HEIGHT_PX }
}
