import { viewerZoom, type ImageTransform, type Size } from '../../lib/imageTransform'
import type { MediaResourceError } from '../../lib/mediaResourceState'
import { getImageLabel } from '../../lib/paths'
import { withoutCommonFolders } from '../../lib/imageLabels'

export function compareLabels(aPath: string, bPath: string) {
  const A = getImageLabel(aPath)
  const B = getImageLabel(bPath)
  if (A !== B) return { A, B }
  const [left, right] = withoutCommonFolders([aPath, bPath])
  return { A: left, B: right }
}

export type CompareResource = {
  identity: string
  kind: 'full' | 'thumbnail'
  path: string
  url: string
}

export function compareResource(
  path: string | null,
  url: string | null,
  kind: CompareResource['kind'],
): CompareResource | null {
  if (!path || !url) return null
  return {
    identity: `${kind}\u0000${path}\u0000${url}`,
    kind,
    path,
    url,
  }
}

export type DecodedCompareResource = CompareResource & { size: Size }

export function compareFitLabel(scale: number) {
  return scale === 1 ? 'Fit' : `${Number(scale.toFixed(2))}× fit`
}

// Both sides zoom together, but each fits its own original to the stage.
// Preview dimensions can be estimates, even if the thumbnail has decoded.
export function compareZoomDetail(
  left: CompareResource | null,
  right: CompareResource | null,
  { a, b }: { a: ImageTransform; b: ImageTransform },
) {
  const percentA = left?.kind === 'full' ? viewerZoom(a.base, a.scale).percent : null
  const percentB = right?.kind === 'full' ? viewerZoom(b.base, b.scale).percent : null
  if (percentA !== null && percentB !== null) {
    const zoom = percentA === percentB ? `Both images at ${percentA}%` : `A at ${percentA}% and B at ${percentB}%`
    return `${zoom} of original size.`
  }
  function describe(resource: CompareResource | null, percent: number | null) {
    if (percent !== null) return `at ${percent}% of original size`
    return resource ? 'preview' : 'unavailable'
  }
  return `A ${describe(left, percentA)}. B ${describe(right, percentB)}.`
}

// Keep a single keyed node for each resource through decode and reveal.
export function compareImageLayers(
  displayed: CompareResource | null,
  full: CompareResource | null,
  preview: CompareResource | null,
): CompareResource[] {
  const layers = displayed ? [displayed] : []
  if (full && full.identity !== displayed?.identity) layers.push(full)
  if (preview && preview.identity !== displayed?.identity) layers.push(preview)
  return layers
}

export function selectDecodedCompareResource(
  full: CompareResource | null,
  thumbnail: CompareResource | null,
  decoded: ReadonlyMap<string, DecodedCompareResource>,
): DecodedCompareResource | null {
  const original = full && decoded.get(full.identity)
  const preview = thumbnail && decoded.get(thumbnail.identity)
  return original ?? preview ?? null
}

export function retainDecodedResources(
  resources: readonly (CompareResource | null)[],
  decoded: ReadonlyMap<string, DecodedCompareResource>,
): Map<string, DecodedCompareResource> {
  const retained = new Map<string, DecodedCompareResource>()
  for (const resource of resources) {
    const image = resource && decoded.get(resource.identity)
    if (image) retained.set(image.identity, image)
  }
  return retained
}

type Candidate = {
  resource: CompareResource | null
  error: MediaResourceError | null
  unsupported: string | null
  previewFailed: boolean
}

export function comparePairCanCommit(a: Candidate, b: Candidate): boolean {
  // A failed original can still have a usable preview on its way.
  return [a, b].every((side) => side.resource || (side.previewFailed && (side.error || side.unsupported)))
}
