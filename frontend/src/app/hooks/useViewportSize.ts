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
    const update = () => {
      const { innerWidth: width, innerHeight: height } = window
      // Keep dependent layout changes in the same React update as the size.
      onResize(width, height)
      setViewportWidth(width)
      setViewportHeight(height)
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('orientationchange', update)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('orientationchange', update)
    }
  }, [onResize])

  return { viewportWidth, viewportHeight }
}
