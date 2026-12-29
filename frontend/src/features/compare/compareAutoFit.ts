import { maxImageScale, type ImageTransform, type Size } from '../../lib/imageTransform'

export function buildComparePairKey(aPath: string | null, bPath: string | null): string | null {
  if (!aPath || !bPath) return null
  return `${aPath}\u0000${bPath}`
}

// Use the same bounds after a resize and during the next gesture. Both
// sides stop together even if one needs more than 8× fit to reach 1:1.
export function comparePanBounds({ a, b }: { a: ImageTransform; b: ImageTransform }) {
  return { panSlack: 'zoomed', maxScale: maxImageScale(Math.min(a.base, b.base)) } as const
}

// Use the original's coordinates for previews when the metadata is reliable.
// A table may report raw dimensions before the image was rotated for display.
export function compareImageSize(
  kind: 'thumbnail' | 'full',
  decoded: Size,
  original?: Size | null,
): Size {
  if (kind === 'full' || !original) return decoded
  const rotated = (original.width - original.height) * (decoded.width - decoded.height) < 0
  const width = rotated ? original.height : original.width
  const height = rotated ? original.width : original.height
  if (width < decoded.width || height < decoded.height) return decoded

  // Allow one thumbnail pixel of rounding. With contradictory dimensions,
  // show the undistorted preview at its own size.
  const error = Math.abs(width * decoded.height - height * decoded.width)
  return error <= Math.max(width, height) ? { width, height } : decoded
}
