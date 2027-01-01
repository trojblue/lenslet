import { notifyWorkspaceChanged, startWorkspaceRequest, type RequestScope } from './workspace'

type FetchOpts = RequestInit & { timeoutMs?: number }

export class FetchError extends Error {
  status: number
  url: string
  body: unknown
  readonly imageColumnChanged: boolean

  constructor(status: number, message: string, url: string, body?: unknown) {
    const imageColumnChanged = status === 409 && (body as { detail?: unknown } | null)?.detail === 'image_column_changed'
    super(imageColumnChanged ? 'The image column changed.' : message)
    this.name = 'FetchError'
    this.status = status
    this.url = url
    this.body = body
    this.imageColumnChanged = imageColumnChanged
  }
}

export function isImageColumnError(error: unknown): boolean {
  return error instanceof FetchError && error.imageColumnChanged
}

// Missing paths and rejected reads cannot recover by repeating the same
// request. A concurrent analysis can settle, but the column picker owns
// recovery when another reviewer has changed the source.
export function retryImageRead(limit: number) {
  return (failures: number, error: unknown) => {
    if (failures >= limit || isImageColumnError(error)) return false
    if (!(error instanceof FetchError)) return true
    const { status } = error
    return status < 400 || status >= 500 || [408, 409, 425, 429].includes(status)
  }
}

function looksLikeJson(text: string): boolean {
  const trimmed = text.trim()
  return trimmed.startsWith('{') || trimmed.startsWith('[')
}

function parseBodyText(text: string, res: Response): unknown {
  if (!text && (!res.ok || res.status === 204 || res.status === 205)) return null
  if (res.ok || res.headers.get('content-type')?.includes('application/json') || looksLikeJson(text)) {
    try {
      return JSON.parse(text)
    } catch {
      if (res.ok) throw new Error('The server sent an invalid response.')
    }
  }
  return text
}

async function readResponseBody(res: Response, signal?: AbortSignal | null): Promise<unknown> {
  const text = await res.text().catch(error => {
    // A rejected write still has a status. A successful write with a lost
    // receipt must go through the same recovery as a lost connection.
    if (res.ok || error?.name === 'AbortError') throw error
    return ''
  })
  signal?.throwIfAborted()
  const body = parseBodyText(text, res)
  if (res.status === 409 && body && typeof body === 'object' && 'error' in body &&
      body.error === 'workspace_changed') {
    notifyWorkspaceChanged()
  }
  return body
}

function formatValidationDetail(detail: unknown): string | null {
  if (!Array.isArray(detail)) return null
  const messages = detail.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return []
    const item = entry as Record<string, unknown>
    const msg = typeof item.msg === 'string' ? item.msg : null
    if (!msg) return []
    const loc = Array.isArray(item.loc) ? item.loc.map(String).join('.') : null
    return loc ? [`${loc}: ${msg}`] : [msg]
  })
  if (messages.length === 0) return null
  const suffix = messages.length > 3 ? `; +${messages.length - 3} more` : ''
  return `validation failed: ${messages.slice(0, 3).join('; ')}${suffix}`
}

export const RETRY_LATER_MESSAGE = 'Try again in a moment.'

function buildMessage(status: number, body: unknown): string {
  if (body && typeof body === 'object') {
    const maybe = body as Record<string, unknown>
    const err = typeof maybe.error === 'string' ? maybe.error.trim() : null
    const msg = typeof maybe.message === 'string' ? maybe.message.trim() : null
    if (err && msg) return `${err}: ${msg}`
    if (err) return err
    if (msg) return msg
    const detail = typeof maybe.detail === 'string' ? maybe.detail.trim() : formatValidationDetail(maybe.detail)
    if (detail) return detail
  }
  // Request URLs and proxy error pages can contain private paths. Keep
  // diagnostics on FetchError.url and .body, outside the displayed message.
  if (status === 401 || status === 403) return 'You don’t have permission.'
  if (status === 404) return 'Not found.'
  if (status === 408 || status === 504) return 'Request timed out.'
  if (status === 425 || status === 429 || status === 503) return RETRY_LATER_MESSAGE
  return 'The server could not complete the request.'
}

function createAbortBridge(
  timeoutMs: number | undefined,
  signal: AbortSignal | null | undefined,
  timeoutError?: () => Error,
) {
  const ctrl = new AbortController()
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  const abortFromSignal = () => ctrl.abort(signal?.reason)
  if (timeoutMs) {
    timeoutId = setTimeout(() => ctrl.abort(timeoutError?.()), timeoutMs)
  }
  if (signal?.aborted) {
    ctrl.abort(signal.reason)
  } else {
    signal?.addEventListener('abort', abortFromSignal, { once: true })
  }
  return {
    signal: ctrl.signal,
    abort: () => ctrl.abort(),
    cleanup: () => {
      if (timeoutId !== undefined) clearTimeout(timeoutId)
      signal?.removeEventListener('abort', abortFromSignal)
    },
  }
}

// Cancel one consumer's wait even if the underlying read is shared or stalled.
export function withAbortSignal<T>(read: Promise<T>, signal: AbortSignal, onAbort?: () => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      reject(signal.reason)
      onAbort?.()
    }
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    read.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

async function fetchResponse(url: string, options: RequestInit, scope?: RequestScope): Promise<Response> {
  const { response, rejectColumn } = startWorkspaceRequest(url, options, scope)
  const res = await response
  if (res.ok) return res
  const body = await readResponseBody(res, options.signal)
  const error = new FetchError(res.status, buildMessage(res.status, body), url, body)
  if (error.imageColumnChanged) rejectColumn?.()
  throw error
}

export function fetchJSON<T>(url: string, opts: FetchOpts & { scope?: RequestScope } = {}) {
  const { timeoutMs, signal, scope, ...init } = opts
  const abortBridge = createAbortBridge(timeoutMs, signal)

  const promise = fetchResponse(url, { ...init, signal: abortBridge.signal }, scope)
    .then(res => readResponseBody(res, abortBridge.signal) as Promise<T>)
    .finally(abortBridge.cleanup)

  return { promise, abort: abortBridge.abort }
}

// A thumbnail response can be the first measurement of a table photo. Keep
// it with the exact bytes through prefetch, eviction and image-column changes.
export type ImageDimensions = Readonly<{ width: number; height: number }>
const imageDimensions = new WeakMap<Blob, ImageDimensions>()
const thumbnailPreviewPixels = new WeakMap<Blob, number>()
const noStoreBlobs = new WeakSet<Blob>()
const compactThumbnails = new WeakSet<Blob>()

export function isCompactThumbnail(blob: Blob): boolean {
  return compactThumbnails.has(blob)
}

export function isNoStoreBlob(blob: Blob): boolean {
  return noStoreBlobs.has(blob)
}

export function originalImageDimensions(blob: Blob) {
  return imageDimensions.get(blob)
}

export function reusablePreviewPixels(blob: Blob) {
  return thumbnailPreviewPixels.get(blob)
}

async function readBlob(res: Response, signal: AbortSignal) {
  const blob = await res.blob()
  signal.throwIfAborted()
  if (res.headers.get('x-lenslet-thumbnail') === 'compact') compactThumbnails.add(blob)
  const pixels = Number(res.headers.get('X-Lenslet-Thumbnail-Preview-Pixels'))
  if (pixels > 0 && Number.isSafeInteger(pixels)) thumbnailPreviewPixels.set(blob, pixels)
  if (/(?:^|,)\s*no-store\s*(?:,|$)/i.test(res.headers.get('cache-control') ?? '')) noStoreBlobs.add(blob)
  const value = res.headers.get('X-Lenslet-Image-Dimensions')
  if (value && /^[1-9]\d{0,9}x[1-9]\d{0,9}$/.test(value)) {
    const [width, height] = value.split('x').map(Number)
    imageDimensions.set(blob, { width, height })
  }
  return blob
}

export function fetchBlob(url: string, opts: FetchOpts = {}) {
  const { timeoutMs, signal, ...init } = opts
  const abortBridge = createAbortBridge(timeoutMs, signal, () => new FetchError(504, 'Request timed out.', url))

  const read = fetchResponse(url, { ...init, signal: abortBridge.signal }, 'image-column')
    .then(res => readBlob(res, abortBridge.signal))

  // A stalled response body may ignore cancellation or surface a generic
  // AbortError. A deadline must release its slot and leave a retryable error.
  const pending = timeoutMs ? withAbortSignal(read, abortBridge.signal) : read
  return { promise: pending.finally(abortBridge.cleanup), abort: abortBridge.abort }
}
