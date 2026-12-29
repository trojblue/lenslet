import { useCallback, useState } from 'react'
import { api } from '../../api/client'
import { fileCache, previewCache } from '../../lib/blobCache'
import { browserDecodeMediaError, previewDecodeError, type MediaResourceError } from '../../lib/mediaResourceState'
import { useBlobResource } from '../../shared/hooks/useBlobUrl'
import type { PreviewSize } from '../../lib/previewSize'

// A shared read or size upgrade can replace these bytes before decode ends.
export function discardFailedImage(path: string, blob: Blob, preview: boolean): MediaResourceError {
  const cache = preview ? previewCache : fileCache
  cache.discard(path, blob)
  return preview ? previewDecodeError : browserDecodeMediaError()
}

export type DisplayImageSource = {
  path: string
  direct: string | null
  unsupported: string | null
  preview?: PreviewSize
}

// Only an original can try a direct URL and then the file proxy. A preview
// must stay on the compressed endpoint, even on errors and retries.
export function useDisplayImage({ path, direct, unsupported, preview }: DisplayImageSource) {
  const [failed, setFailed] = useState<{ url: string; error: MediaResourceError } | null>(null)
  // A magnifier offering its proxy transfer already tried the direct URL.
  // Starting that URL again would abandon the in-flight fallback.
  const [failedDirect, setFailedDirect] = useState(() =>
    direct && !preview && fileCache.hasHandoff(path) ? direct : null,
  )
  const directUrl = preview || direct === failedDirect ? null : direct
  const identity = preview ? `preview\u0000${path}` : path
  // Size is a transfer hint. Zooming or resizing the current preview should
  // not start a second download or change which pixels 1:1 refers to.
  const file = useBlobResource(
    path && !directUrl && !unsupported
      ? signal => preview ? api.getPreview(path, signal, preview) : api.getFile(path, signal)
      : null,
    [directUrl],
    { source: 'proxy', unsupportedReason: unsupported, identity },
  )
  const proxy = !directUrl && !unsupported && file.identity === identity ? file : null
  const failure = proxy?.status === 'error' ? proxy : null
  const ready = proxy?.status === 'ready' ? proxy : null
  const url = directUrl ?? ready?.url ?? null
  const onError = useCallback((src: string) => {
    if (src === directUrl) setFailedDirect(src)
    else if (src === ready?.url) setFailed({ url: src, error: discardFailedImage(path, ready.blob, !!preview) })
  }, [directUrl, path, preview, ready])

  return {
    url,
    onError,
    error: failed?.url === url ? failed.error : failure?.error ?? null,
    retry: failure?.error.retryable ? failure.retry : null,
  }
}

// The element that finishes decoding is also the element that will be shown.
export function decodeImage(
  image: HTMLImageElement,
  url: string,
  onDecoded: (image: HTMLImageElement) => void,
  onError: () => void,
): void {
  const current = () => image.isConnected && (image.currentSrc || image.src) === url
  void image.decode().then(
    () => {
      if (current()) onDecoded(image)
    },
    () => {
      if (current()) onError()
    },
  )
}
