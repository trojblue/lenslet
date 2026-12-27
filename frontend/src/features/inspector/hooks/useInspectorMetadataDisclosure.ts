import { useEffect, useLayoutEffect, useRef, useState } from 'react'

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

export function useInspectorMetadataDisclosure(text: string, label?: string) {
  const ref = useRef<HTMLDivElement>(null)
  const [clipped, setClipped] = useState(false)
  const [revealed, setRevealed] = useState<string | null>(null)
  const expanded = revealed === text
  if (revealed !== null && !expanded) setRevealed(null)

  useIsomorphicLayoutEffect(() => {
    const parent = ref.current
    if (!parent || expanded) return
    const measure = () => {
      if (!parent.clientWidth) return
      // FilenameText can clip either part inside a row that otherwise fits.
      const cells = Array.from(parent.querySelectorAll('[data-clamp], [data-clamp] :is(.filename-start, .filename-ending)'))
      const disclosure = parent.querySelector<HTMLElement>('[aria-expanded]')
      // A long line that overflows by more than the whole button cannot fit
      // without it. Avoid forcing a separate layout for each such table row.
      if (disclosure && cells.some((cell) => cell.scrollWidth > cell.clientWidth + disclosure.offsetWidth)) return
      // Check the space available without the disclosure, otherwise the button
      // can keep the value clipped after the panel has grown wide enough.
      // Restore the original wrapping as well as the full width. A clipped
      // filename deliberately reserves its second line for the identifier.
      if (disclosure) parent.removeAttribute('data-clipped')
      try {
        setClipped(cells.some((cell) =>
          cell.scrollWidth > cell.clientWidth || cell.scrollHeight > cell.clientHeight))
      } finally {
        if (disclosure) parent.setAttribute('data-clipped', 'true')
      }
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(parent)
    return () => observer.disconnect()
  }, [expanded, text, label])

  return { ref, clipped, expanded, toggle: () => setRevealed(expanded ? null : text) }
}
