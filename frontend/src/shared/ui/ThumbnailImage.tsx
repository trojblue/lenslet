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
  onReady: (image: HTMLImageElement) => void
  onError: () => void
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
  src, prepared, alt, width, height, className = '', draggable, loading = 'lazy', decoded, onReady, onError,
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
    if (image === current) return
    if (current) release(current, src)
    slot.append(image)
    if (image.src) {
      detached?.delete(src)
      onReady(image)
      return
    }
    // The same path may be requested again after a retry or refresh.
    // Only the image still owned by this slot can reveal or fail the card.
    const ready = () => { if (slot.firstElementChild === image) onReady(image) }
    const fail = () => { if (slot.firstElementChild === image) onError() }
    const decode = () => { void image.decode().then(ready, fail) }
    image.decoding = 'async'
    image.loading = loading
    if (loading === 'lazy') {
      // Let the browser defer network-backed ranking photos until needed.
      image.onerror = fail
      image.onload = decode
    }
    image.src = src
    // The virtual grid has already fetched the bytes. Waiting for a load
    // event here can cost several frames while moving between rows.
    if (loading === 'eager') decode()
  }, [src, prepared, alt, width, height, className, draggable, loading, decoded, onReady, onError])

  return <span className="contents" ref={host} />
}
