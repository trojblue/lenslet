import { useCallback, useEffect, useState } from 'react'
import {
  getBrowserZoomWarningBucket,
  resolveVisibleBrowserZoomPercent,
} from '../utils/appShellHelpers'

const DISPLAY_SCALES = [1, 1.25, 1.5, 1.75, 2, 3, 4]
const WINDOW_BORDER_ALLOWANCE = 20
const DISMISSED_ZOOM_KEY = 'dismissedBrowserZoom'

function readDismissedZoom(): number | null {
  try {
    return Number(window.localStorage.getItem(DISMISSED_ZOOM_KEY)) || null
  } catch {
    return null
  }
}

type ZoomViewport = Pick<Window, 'innerWidth' | 'innerHeight' | 'outerWidth' | 'outerHeight' | 'devicePixelRatio'> & {
  screen: Pick<Screen, 'width'>
  visualViewport?: Pick<VisualViewport, 'scale'> | null
}

type ZoomReading = {
  width: number
  height: number
  dpr: number
  displayScale: number | null
  percent: number | null
}

function initialDisplayScale(view: ZoomViewport): number | null {
  const { innerWidth, innerHeight, outerWidth, outerHeight, devicePixelRatio } = view
  if (innerWidth <= 0 || innerHeight <= 0 || outerWidth <= 0 || outerHeight <= 0) return null

  // A full-width viewport (allowing for window borders) gives us the actual
  // display scale, including custom OS scaling. A docked pane can narrow it.
  const border = outerWidth - innerWidth
  if (border >= 0 && (border <= WINDOW_BORDER_ALLOWANCE || innerWidth === view.screen.width)) {
    return devicePixelRatio
  }

  // On a cold load an ordinary high-DPI display with a sidebar can look like
  // a zoomed tab. If both are plausible, require agreement on both axes.
  const candidates = DISPLAY_SCALES.filter(scale => {
    const zoom = devicePixelRatio / scale
    const frameWidth = outerWidth - innerWidth * zoom
    const frameHeight = outerHeight - innerHeight * zoom
    if (frameWidth < -2 || frameWidth > WINDOW_BORDER_ALLOWANCE || frameHeight < -2) return false
    return zoom < 1 || !DISPLAY_SCALES.includes(devicePixelRatio) || frameHeight <= 2
  })
  return candidates.length === 1 ? candidates[0] : null
}

export function measureBrowserZoom(view: ZoomViewport, previous?: ZoomReading | null): ZoomReading {
  const { innerWidth: width, innerHeight: height, devicePixelRatio: dpr } = view
  const sameLayout = previous?.width === width && previous.height === height
  const samePixels = previous
    && Math.abs(previous.width * previous.dpr - width * dpr) <= previous.dpr + dpr
    && Math.abs(previous.height * previous.dpr - height * dpr) <= previous.dpr + dpr

  // Page zoom changes the CSS viewport and DPR together. Keep the original
  // display scale even when the new DPR happens to equal another OS scale.
  const keepScale = previous?.dpr === dpr || samePixels || (sameLayout && !DISPLAY_SCALES.includes(dpr))
  const displayScale = keepScale && previous?.displayScale ? previous.displayScale : initialDisplayScale(view)
  const zoom = displayScale ? dpr * (view.visualViewport?.scale ?? 1) / displayScale : 0
  const percent = Number.isFinite(zoom) && zoom > 0
    ? Math.min(500, Math.max(25, Math.round(zoom * 100)))
    : null
  if (sameLayout && previous.dpr === dpr && previous.percent === percent) return previous
  return { width, height, dpr, displayScale, percent }
}

export function useBrowserZoomWarning(): {
  visibleBrowserZoomPercent: number | null
  dismissBrowserZoomWarning: () => void
} {
  const [reading, setReading] = useState(() => (
    typeof window === 'undefined' ? null : measureBrowserZoom(window)
  ))
  const browserZoomPercent = reading?.percent ?? null
  const [dismissedZoom, setDismissedZoom] = useState(readDismissedZoom)

  useEffect(() => {
    if (typeof window === 'undefined') return
    // During rotation a mobile browser can report intermediate viewport
    // sizes. Keep those for calibration without rerendering the app.
    let previous = reading
    const update = () => {
      const next = measureBrowserZoom(window, previous)
      if (next.dpr !== previous?.dpr || next.percent !== previous.percent) setReading(next)
      previous = next
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('orientationchange', update)
    const viewport = window.visualViewport
    if (viewport) viewport.addEventListener('resize', update)
    const resolution = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
    resolution.addEventListener('change', update)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('orientationchange', update)
      if (viewport) viewport.removeEventListener('resize', update)
      resolution.removeEventListener('change', update)
    }
  }, [reading])

  const visibleBrowserZoomPercent = resolveVisibleBrowserZoomPercent(browserZoomPercent, dismissedZoom)

  const dismissBrowserZoomWarning = useCallback(() => {
    const bucket = getBrowserZoomWarningBucket(browserZoomPercent)
    if (bucket === null) return
    setDismissedZoom(bucket)
    try {
      window.localStorage.setItem(DISMISSED_ZOOM_KEY, String(bucket))
    } catch {
      // Storage can be blocked. Keep the dismissal for this page.
    }
  }, [browserZoomPercent])

  return { visibleBrowserZoomPercent, dismissBrowserZoomWarning }
}
