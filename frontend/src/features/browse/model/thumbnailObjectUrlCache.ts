import { thumbCache, type BlobLRUCache } from '../../../lib/blobCache'
import { isCompactThumbnail, isNoStoreBlob, originalImageDimensions } from '../../../lib/fetcher'
import type { MediaResourceError } from '../../../lib/mediaResourceState'
import { decodeThumbnailBeforeReveal } from './thumbnailReveal'

export type ThumbnailObjectUrlLease = {
  readonly url: string
  release: () => void
}

type ObjectUrlApi = {
  createObjectURL: (blob: Blob) => string
  revokeObjectURL: (url: string) => void
}

type CacheEntry = {
  key: string
  blob: Blob
  url: string
  bytes: number
  refs: number
  retired: boolean
  revoked: boolean
}

type FailedEntry = { key: string; error: MediaResourceError }

function normalizedPathPrefix(prefix: string): string {
  const value = prefix ? `/${prefix.replace(/^\/+/, '')}` : '/'
  return value === '/' ? value : value.replace(/\/+$/, '')
}

function pathMatchesPrefix(path: string, prefix: string): boolean {
  const normalizedPath = path.startsWith('/')
    ? path.replace(/\/+$/, '')
    : `/${path.replace(/\/+$/, '')}`
  return prefix === '/' || normalizedPath === prefix || normalizedPath.startsWith(`${prefix}/`)
}

export class ThumbnailObjectUrlCache {
  private readonly entries = new Map<string, CacheEntry | FailedEntry>()
  private totalBytes = 0

  constructor(
    private readonly limits: { maxEntries: number; maxBytes: number },
    private readonly objectUrls: ObjectUrlApi,
    private readonly blobs: Pick<BlobLRUCache, 'discard' | 'notifyAvailable'>,
  ) {}

  peekUrl(key: string): string | null {
    const entry = this.entries.get(key)
    return entry && 'url' in entry ? entry.url : null
  }

  isNoStore(key: string): boolean {
    const entry = this.entries.get(key)
    return !!entry && 'blob' in entry && isNoStoreBlob(entry.blob)
  }

  canEnlarge(key: string, url: string): boolean {
    const entry = this.entries.get(key)
    return !!entry && 'blob' in entry && entry.url === url
      && isCompactThumbnail(entry.blob) && !isNoStoreBlob(entry.blob)
  }

  peekDimensions(key: string, url?: string) {
    const entry = this.entries.get(key)
    if (!entry || !('blob' in entry) || (url !== undefined && url !== entry.url)) return undefined
    return originalImageDimensions(entry.blob)
  }

  peekFailure(key: string): MediaResourceError | null {
    const entry = this.entries.get(key)
    return entry && 'error' in entry ? entry.error : null
  }

  // A late decode can race a new photo or a sharper thumbnail for the same
  // path. Retire only the failed URL and the exact bytes that produced it.
  discard(key: string, url: string): void {
    const entry = this.entries.get(key)
    if (!entry || !('url' in entry) || entry.url !== url) return
    this.retire(entry)
    this.blobs.discard(key, entry.blob)
  }

  // A terminal decode failure must survive a row remount. It shares the
  // thumbnail entry limit and is retired on folder or source refresh.
  recordFailure(key: string, error: MediaResourceError): void {
    if (error.status !== 422 || error.retryable || this.entries.has(key)) return
    this.entries.set(key, { key, error })
    this.trim()
    if (this.peekFailure(key)) this.blobs.notifyAvailable(key)
  }

  acquireExisting(key: string): ThumbnailObjectUrlLease | null {
    const entry = this.entries.get(key)
    if (!entry || 'error' in entry) return null
    this.touch(entry)
    return this.lease(entry)
  }

  acquire(key: string, blob: Blob): ThumbnailObjectUrlLease {
    const current = this.entries.get(key)
    if (current && 'blob' in current && current.blob === blob) {
      this.touch(current)
      return this.lease(current)
    }
    return this.install(key, blob, this.objectUrls.createObjectURL(blob))
  }

  // Keep the compact lease and its decoded pixels available throughout a
  // resize. A failed decode or a concurrent refresh must leave them alone.
  async enlarge(key: string, url: string, blob: Blob, signal: AbortSignal) {
    if (signal.aborted || isCompactThumbnail(blob) || !this.canEnlarge(key, url)) return
    const next = this.objectUrls.createObjectURL(blob)
    try {
      const image = new Image()
      image.src = next
      await decodeThumbnailBeforeReveal(image)
      if (!signal.aborted && this.canEnlarge(key, url)) {
        return { lease: this.install(key, blob, next), image }
      }
    } catch {
      this.blobs.discard(key, blob)
    } finally {
      if (this.peekUrl(key) !== next) this.objectUrls.revokeObjectURL(next)
    }
  }

  private install(key: string, blob: Blob, url: string): ThumbnailObjectUrlLease {
    const current = this.entries.get(key)
    if (current) this.retire(current)
    const entry: CacheEntry = {
      key,
      blob,
      url,
      bytes: blob.size,
      refs: 0,
      retired: false,
      revoked: false,
    }
    this.entries.set(key, entry)
    this.totalBytes += entry.bytes
    const lease = this.lease(entry)
    this.trim()
    return lease
  }

  evictPrefix(prefix: string): void {
    const normalizedPrefix = normalizedPathPrefix(prefix)
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (pathMatchesPrefix(key, normalizedPrefix)) this.retire(entry)
    }
  }

  clear(): void {
    for (const entry of Array.from(this.entries.values())) this.retire(entry)
  }

  getSize(): number {
    return this.entries.size
  }

  private lease(entry: CacheEntry): ThumbnailObjectUrlLease {
    entry.refs += 1
    let released = false
    return {
      url: entry.url,
      release: () => {
        if (released) return
        released = true
        entry.refs = Math.max(0, entry.refs - 1)
        if (entry.retired && entry.refs === 0) this.finalize(entry)
        else if (!entry.refs && isNoStoreBlob(entry.blob)) {
          // A layout change can move the same active photo to another row.
          queueMicrotask(() => { if (!entry.refs) this.retire(entry) })
        }
        this.trim()
      },
    }
  }

  private touch(entry: CacheEntry): void {
    if (this.entries.get(entry.key) !== entry) return
    this.entries.delete(entry.key)
    this.entries.set(entry.key, entry)
  }

  private retire(entry: CacheEntry | FailedEntry): void {
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key)
    if ('error' in entry || entry.retired) return
    entry.retired = true
    if (entry.refs === 0) this.finalize(entry)
  }

  private finalize(entry: CacheEntry): void {
    if (entry.revoked) return
    entry.revoked = true
    this.totalBytes = Math.max(0, this.totalBytes - entry.bytes)
    try {
      this.objectUrls.revokeObjectURL(entry.url)
    } catch {
      // The browser owns object URL teardown; revocation failures are non-fatal.
    }
  }

  private trim(): void {
    while (
      this.entries.size > this.limits.maxEntries
      || this.totalBytes > this.limits.maxBytes
    ) {
      const candidate = Array.from(this.entries.values()).find((entry) => 'error' in entry || entry.refs === 0)
      if (!candidate) return
      this.retire(candidate)
    }
  }
}

export const thumbnailObjectUrlCache = new ThumbnailObjectUrlCache(
  { maxEntries: 400, maxBytes: 20 * 1024 * 1024 },
  {
    createObjectURL: (blob) => URL.createObjectURL(blob),
    revokeObjectURL: (url) => URL.revokeObjectURL(url),
  },
  thumbCache,
)
