import { useLayoutEffect, useRef } from 'react'

type Props = {
  src: string
  prepared?: HTMLImageElement
  alt: string
  width?: number
  height?: number
  className?: string
  draggable?: boolean
  loading?: 'eager' | 'lazy'
  decoded: boolean
  onLoad: (image: HTMLImageElement) => void
  onError: (image: HTMLImageElement) => void
  onRestore?: () => void
}

// Regrouping rows remounts cells. Even a cached blob URL takes another frame
// to load into a new img, so keep the decoded node for this commit only.
let detached: Map<string, HTMLImageElement> | undefined

function release(image: HTMLImageElement, src: string) {
  image.onload = image.onerror = null
  image.remove()
  if (image.dataset.thumbnailReveal !== 'decoded' || image.currentSrc !== image.src
    || !image.complete || !image.naturalWidth) return
  if (!detached) {
    detached = new Map()
    queueMicrotask(() => { detached = undefined })
  }
  detached.set(src, image)
}

export default function ThumbnailImage({
  src, prepared, alt, width, height, className = '', draggable, loading = 'lazy', decoded, onLoad, onError, onRestore,
}: Props) {
  const host = useRef<HTMLSpanElement>(null)

  useLayoutEffect(() => {
    const slot = host.current
    return () => {
      const image = slot?.firstElementChild
      if (image instanceof HTMLImageElement) release(image, src)
    }
  }, [src])

  useLayoutEffect(() => {
    const slot = host.current
    if (!slot) return
    const current = slot.firstElementChild as HTMLImageElement | null
    const staged = prepared?.currentSrc === src && !prepared.parentNode && prepared.naturalWidth > 0
      ? prepared : null
    const reuse = decoded && current && current.complete && current.naturalWidth > 0
    const image = reuse ? current : detached?.get(src) ?? staged ?? current ?? new Image()
    image.alt = alt
    image.className = className
    image.dataset.thumbnailReveal = decoded ? 'decoded' : 'pending'
    if (draggable !== undefined) image.draggable = draggable
    else image.removeAttribute('draggable')
    if (width) image.width = width
    else image.removeAttribute('width')
    if (height) image.height = height
    else image.removeAttribute('height')
    image.onload = () => onLoad(image)
    image.onerror = () => onError(image)
    if (image.loading !== loading) image.loading = loading
    if (image === current) return
    if (current) release(current, src)
    slot.append(image)
    if (image.src) {
      detached?.delete(src)
      onRestore?.()
    } else {
      image.decoding = 'async'
      image.src = src
    }
  }, [src, prepared, alt, width, height, className, draggable, loading, decoded, onLoad, onError, onRestore])

  return <span className="contents" ref={host} />
}
