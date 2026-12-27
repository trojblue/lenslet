import { useCallback, useState } from 'react'
import { api } from '../../api/client'
import { browserDecodeMediaError } from '../../lib/mediaResourceState'
import { useBlobResource } from '../../shared/hooks/useBlobUrl'

const DECODE_ERROR = browserDecodeMediaError()

// An allowed direct URL falls back to the file proxy once. A failed proxy
// decode is terminal, including for files that start on the proxy.
export function useOriginalImage(
  path: string | undefined,
  direct: string | null,
  unsupported: string | null,
) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const [failedDirect, setFailedDirect] = useState<string | null>(null)
  const directUrl = direct === failedDirect ? null : direct
  const file = useBlobResource(
    path && !directUrl && !unsupported ? signal => api.getFile(path, signal) : null,
    [directUrl],
    { source: 'proxy', unsupportedReason: unsupported, identity: path },
  )
  const proxy = !directUrl && !unsupported && file.identity === path ? file : null
  const failure = proxy?.status === 'error' ? proxy : null
  const url = directUrl ?? (proxy?.status === 'ready' ? proxy.url : null)
  const onError = useCallback((src: string) => {
    if (src === directUrl) setFailedDirect(src)
    else setFailedUrl(src)
  }, [directUrl])

  return {
    url,
    onError,
    error: url && failedUrl === url ? DECODE_ERROR : failure?.error ?? null,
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
