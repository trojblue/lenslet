import { fitImageToContainer, type Size } from './imageTransform'

export type PreviewSize = 'compact' | 'standard'

// Hover and the next image share the viewer's fit. Leave headroom for
// fine detail and modest zoom before choosing the 1,280 px copy.
export function previewSizeFor(
  image: Size | null | undefined, frame: Size, pixelRatio = globalThis.devicePixelRatio,
): PreviewSize {
  if (!image || !(pixelRatio > 0) || !(image.width > 0 && image.height > 0)) return 'standard'
  const edge = Math.max(image.width, image.height)
  if (edge <= 2048) return 'standard'
  const pixels = edge * fitImageToContainer(frame, image).base * pixelRatio
  return pixels <= 896 ? 'compact' : 'standard'
}
