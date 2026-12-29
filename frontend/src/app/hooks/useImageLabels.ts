import { useLayoutEffect, useMemo, useRef } from 'react'
import { imageLabels, type ImageLabel, type ImageLabels } from '../../lib/imageLabels'

export function useImageLabels(paths: readonly string[], gallery: string): ImageLabel {
  const committed = useRef<ImageLabels>()
  const index = useMemo(() => imageLabels(paths, gallery, committed.current), [paths, gallery])
  useLayoutEffect(() => { committed.current = index }, [index])
  return index.label
}
