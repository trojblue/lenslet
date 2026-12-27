import { useLayoutEffect, useMemo, useRef } from 'react'
import { createImageLabeler, type ImageLabel } from '../../lib/imageLabels'

type LabelIndex = { paths: readonly string[], gallery: string, label: ImageLabel }

export function useImageLabels(paths: readonly string[], gallery: string): ImageLabel {
  const committed = useRef<LabelIndex | null>(null)
  const index = useMemo(() => {
    const previous = committed.current
    // Ratings and other metadata changes can replace an otherwise identical list.
    if (previous && gallery === previous.gallery && paths.length === previous.paths.length
      && paths.every((path, i) => path === previous.paths[i])) return previous
    return { paths, gallery, label: createImageLabeler(paths, gallery) }
  }, [paths, gallery])
  useLayoutEffect(() => { committed.current = index }, [index])
  return index.label
}
