import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { api } from '../../../api/client'
import type { BrowseItemPayload } from '../../../lib/types'
import { useBlobResource } from '../../../shared/hooks/useBlobUrl'
import { directOriginalImageUrl, originalMediaUnsupportedReason } from '../../media/originalImageResource'
import { useDisplayImage } from '../../media/useDisplayImage'
import { compareImageSize } from '../compareAutoFit'
import {
  compareResource, retainDecodedResources, selectDecodedCompareResource,
  type CompareResource, type DecodedCompareResource,
} from '../comparePresentation'

export function useCompareImage(item: BrowseItemPayload, proxy: boolean) {
  const path = item.path
  const [decoded, setDecoded] = useState(() => new Map<string, DecodedCompareResource>())
  const [failedPreviewUrl, setFailedPreviewUrl] = useState<string | null>(null)
  const current = useRef<{ full?: string; preview?: string }>({})
  const direct = directOriginalImageUrl(item, proxy)
  const unsupported = originalMediaUnsupportedReason(item)
  const { url, error, retry, onError: failOriginal } = useDisplayImage({ path, direct, unsupported })
  const thumb = useBlobResource(signal => api.getThumb(path, signal), [], { source: 'thumbnail', identity: path })
  const previewFailed = thumb.status === 'error' || (thumb.status === 'ready' && thumb.url === failedPreviewUrl)
  const full = compareResource(path, error ? null : url, 'full')
  const preview = compareResource(path, thumb.status === 'ready' && !previewFailed ? thumb.url : null, 'thumbnail')

  useLayoutEffect(() => {
    current.current = { full: full?.identity, preview: preview?.identity }
    setDecoded((previous) => {
      const retained = retainDecodedResources([full, preview], previous)
      return retained.size === previous.size ? previous : retained
    })
  }, [full?.identity, preview?.identity])

  const onDecoded = useCallback((resource: CompareResource, image: HTMLImageElement) => {
    const id = resource.identity
    if (id !== current.current.full && id !== current.current.preview) return
    const size = compareImageSize(resource.kind, {
      width: image.naturalWidth,
      height: image.naturalHeight,
    }, item)
    // A navigation can interrupt this decode. React may replay the updater
    // while the layer registers with the pair. Keep one identity per decode
    // so a replay cannot trigger another registration before paint.
    const decodedImage = { ...resource, size }
    setDecoded((previous) => {
      if (previous.has(id)) return previous
      return new Map(previous).set(id, decodedImage)
    })
  }, [item])
  const onError = useCallback((resource: CompareResource) => {
    if (resource.identity === current.current.preview) setFailedPreviewUrl(resource.url)
    if (resource.identity === current.current.full) failOriginal(resource.url)
  }, [failOriginal])
  const resource = selectDecodedCompareResource(full, preview, decoded)
  const side = useMemo(() => (
    { item, error, unsupported, retry, resource, previewFailed, retrying: false }
  ), [item, error, unsupported, retry, resource, previewFailed])

  return {
    full,
    preview: resource?.kind === 'full' ? null : preview,
    onDecoded,
    onError,
    side,
  }
}

export type CompareSide = ReturnType<typeof useCompareImage>['side']
