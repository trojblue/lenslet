import { useEffect, useState } from 'react'

export type ViewportSize = {
  viewportWidth: number
  viewportHeight: number
}

export function useViewportSize(onResize: (width: number, height: number) => void): ViewportSize {
  const [viewportWidth, setViewportWidth] = useState(() => (
    typeof window === 'undefined' ? 1440 : window.innerWidth
  ))
  const [viewportHeight, setViewportHeight] = useState(() => (
    typeof window === 'undefined' ? 900 : window.innerHeight
  ))

  useEffect(() => {
    if (typeof window === 'undefined') return
    // WebKit can paint after visualViewport resizes but before the window
    // event. React to whichever reports the new layout first. A pinch or
    // software keyboard that changes only the visual viewport is irrelevant.
    const visual = window.visualViewport
    let lastWidth: number
    let lastHeight: number
    const update = () => {
      const { innerWidth: width, innerHeight: height } = window
      if (lastWidth === width && lastHeight === height) return
      lastWidth = width
      lastHeight = height
      // Keep dependent layout changes in the same React update as the size.
      onResize(width, height)
      setViewportWidth(width)
      setViewportHeight(height)
    }
    update()
    window.addEventListener('resize', update)
    visual?.addEventListener('resize', update)
    window.addEventListener('orientationchange', update)
    return () => {
      window.removeEventListener('resize', update)
      visual?.removeEventListener('resize', update)
      window.removeEventListener('orientationchange', update)
    }
  }, [onResize])

  return { viewportWidth, viewportHeight }
}
