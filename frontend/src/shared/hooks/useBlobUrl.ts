import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DependencyList,
  type MutableRefObject,
} from 'react'
import {
  isAbortMediaError,
  mediaErrorFromUnknown,
  type BlobMediaResourceState,
  type MediaResourceSource,
} from '../../lib/mediaResourceState'

export type PendingRevoke = {
  url: string
  cancel: () => void
}

function revokeObjectUrl(url: string): void {
  try {
    URL.revokeObjectURL(url)
  } catch {
    // Ignore URL revocation errors.
  }
}

export function scheduleObjectUrlRevoke(url: string, onFinalize: () => void): PendingRevoke {
  let finalized = false
  const finalize = () => {
    if (finalized) return
    finalized = true
    onFinalize()
  }

  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    let frameA = 0
    let frameB = 0
    frameA = window.requestAnimationFrame(() => {
      frameB = window.requestAnimationFrame(() => {
        finalize()
        revokeObjectUrl(url)
      })
    })
    return {
      url,
      cancel: () => {
        if (frameA) window.cancelAnimationFrame(frameA)
        if (frameB) window.cancelAnimationFrame(frameB)
        finalize()
      },
    }
  }

  const timeoutId = setTimeout(() => {
    finalize()
    revokeObjectUrl(url)
  }, 0)
  return {
    url,
    cancel: () => {
      clearTimeout(timeoutId)
      finalize()
    },
  }
}

function clearObjectUrls(
  urlRef: MutableRefObject<string | null>,
  pendingRevokesRef: MutableRefObject<PendingRevoke[]>,
): void {
  const pending = pendingRevokesRef.current
  pendingRevokesRef.current = []
  for (const entry of pending) {
    entry.cancel()
    revokeObjectUrl(entry.url)
  }
  if (urlRef.current) revokeObjectUrl(urlRef.current)
  urlRef.current = null
}

export function useBlobResource(
  fetcher: ((signal: AbortSignal) => Promise<Blob>) | null,
  deps: DependencyList,
  options: {
    source?: MediaResourceSource
    unsupportedReason?: string | null
    identity?: string
  } = {},
): BlobMediaResourceState {
  const source = options.source ?? 'blob'
  const unsupportedReason = options.unsupportedReason ?? null
  const identity = options.identity
  const [state, setState] = useState<BlobMediaResourceState>({ status: 'idle' })
  const requestIdRef = useRef(0)
  const urlRef = useRef<string | null>(null)
  const pendingRevokesRef = useRef<PendingRevoke[]>([])
  const [retryToken, setRetryToken] = useState(0)
  const retry = useCallback(() => {
    setRetryToken((token) => token + 1)
  }, [])

  useEffect(() => {
    if (unsupportedReason || !fetcher) {
      clearObjectUrls(urlRef, pendingRevokesRef)
      setState(unsupportedReason
        ? { status: 'unsupported', reason: unsupportedReason, identity }
        : { status: 'idle', identity })
      return
    }

    const request = new AbortController()
    const requestId = requestIdRef.current + 1
    requestIdRef.current = requestId
    setState({ status: 'loading', requestId, source, identity })

    const load = async () => {
      try {
        const blob = await fetcher(request.signal)
        if (request.signal.aborted || requestIdRef.current !== requestId) return
        const next = URL.createObjectURL(blob)
        const previous = urlRef.current
        urlRef.current = next
        setState({ status: 'ready', requestId, source, url: next, blob, identity })
        if (previous) {
          const revoke = scheduleObjectUrlRevoke(previous, () => {
            pendingRevokesRef.current = pendingRevokesRef.current.filter(entry => entry.url !== previous)
          })
          pendingRevokesRef.current.push(revoke)
        }
      } catch (error) {
        if (request.signal.aborted || requestIdRef.current !== requestId) return
        setState(isAbortMediaError(error)
          ? { status: 'idle', identity }
          : { status: 'error', requestId, error: mediaErrorFromUnknown(error), retry, identity })
      }
    }
    void load()

    return () => request.abort()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, retryToken, source, unsupportedReason, identity])

  useEffect(() => () => clearObjectUrls(urlRef, pendingRevokesRef), [])

  return state
}
