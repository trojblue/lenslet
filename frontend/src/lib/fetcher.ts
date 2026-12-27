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

function parseBodyText(text: string, contentType: string): unknown {
  if (!text) return null
  if (contentType.includes('application/json') || looksLikeJson(text)) {
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }
  return text
}

async function readResponseBody(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => '')
  const body = parseBodyText(text, res.headers.get('content-type') || '')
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

function buildMessage(status: number, body: unknown, url: string): string {
  if (body && typeof body === 'object') {
    const maybe = body as Record<string, unknown>
    const err = typeof maybe.error === 'string' ? maybe.error : null
    const msg = typeof maybe.message === 'string' ? maybe.message : null
    if (err && msg) return `${err}: ${msg}`
    if (err) return err
    if (msg) return msg
    if (typeof maybe.detail === 'string') return maybe.detail
    const validationMessage = formatValidationDetail(maybe.detail)
    if (validationMessage) return validationMessage
  }
  if (typeof body === 'string' && body) return body
  return `HTTP ${status} for ${url}`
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
  const body = await readResponseBody(res)
  const error = new FetchError(res.status, buildMessage(res.status, body, url), url, body)
  if (error.imageColumnChanged) rejectColumn?.()
  throw error
}

export function fetchJSON<T>(url: string, opts: FetchOpts & { scope?: RequestScope } = {}) {
  const { timeoutMs, signal, scope, ...init } = opts
  const abortBridge = createAbortBridge(timeoutMs, signal)

  const promise = fetchResponse(url, { ...init, signal: abortBridge.signal }, scope)
    .then(res => readResponseBody(res) as Promise<T>)
    .finally(abortBridge.cleanup)

  return { promise, abort: abortBridge.abort }
}

// A thumbnail response can be the first measurement of a table photo. Keep
// it with the exact bytes through prefetch, eviction and image-column changes.
export type ImageDimensions = Readonly<{ width: number; height: number }>
const imageDimensions = new WeakMap<Blob, ImageDimensions>()

export function originalImageDimensions(blob: Blob) {
  return imageDimensions.get(blob)
}

async function readBlob(res: Response) {
  const blob = await res.blob()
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

  const read = fetchResponse(url, { ...init, signal: abortBridge.signal }, 'image-column').then(readBlob)

  // A stalled response body may ignore cancellation or surface a generic
  // AbortError. A deadline must release its slot and leave a retryable error.
  const pending = timeoutMs ? withAbortSignal(read, abortBridge.signal) : read
  return { promise: pending.finally(abortBridge.cleanup), abort: abortBridge.abort }
}
