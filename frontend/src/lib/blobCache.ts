import { withAbortSignal } from './fetcher'

// Shared by hover preview, viewer, compare, and prefetch flows so cache
// eviction, request deduplication, and abort ownership stay centralized.

interface CacheEntry {
  blob: Blob
  size: number
}

type AbortableBlobFetchResult = {
  promise: Promise<Blob>
  abort?: () => void
  prioritize?: () => void
}

type InflightEntry = AbortableBlobFetchResult & { consumers: number }
type BlobRequest = { cacheLimit?: number; signal?: AbortSignal }
type BlobFetchResult = Promise<Blob> | AbortableBlobFetchResult
type BlobFetcher = () => BlobFetchResult

function isAbortableBlobFetchResult(result: BlobFetchResult): result is AbortableBlobFetchResult {
  return typeof result === 'object' && result !== null && 'promise' in result
}

export class BlobLRUCache {
  private readonly store = new Map<string, CacheEntry>()
  private readonly inflight = new Map<string, InflightEntry>()
  private readonly listeners = new Map<string, Set<() => void>>()
  private totalBytes = 0

  constructor(private readonly maxBytes: number) {}

  getMaxBytes(): number {
    return this.maxBytes
  }

  getTotalBytes(): number {
    return this.totalBytes
  }

  getSize(): number {
    return this.store.size
  }

  has(key: string): boolean {
    return this.store.has(key)
  }

  prioritize(key: string): void {
    this.inflight.get(key)?.prioritize?.()
  }

  // Only failed surfaces listen. A successful retry elsewhere lets them
  // decode the fresh bytes without starting another network request.
  onAvailable(key: string, listener: () => void): () => void {
    const listeners = this.listeners.get(key) ?? new Set<() => void>()
    this.listeners.set(key, listeners)
    listeners.add(listener)
    return () => {
      if (listeners.delete(listener) && !listeners.size) this.listeners.delete(key)
    }
  }

  get(key: string): Blob | undefined {
    const hit = this.store.get(key)
    if (!hit) return undefined
    this.store.delete(key)
    this.store.set(key, hit)
    return hit.blob
  }

  private evictIfNeeded(extraBytes: number): void {
    while (this.totalBytes + extraBytes > this.maxBytes && this.store.size > 0) {
      const oldestKey = this.store.keys().next().value as string | undefined
      if (oldestKey == null) break
      
      const old = this.store.get(oldestKey)
      if (old) {
        this.totalBytes -= old.size
      }
      this.store.delete(oldestKey)
    }
  }

  set(key: string, blob: Blob): void {
    const size = blob.size || 0
    
    if (size > this.maxBytes) {
      return
    }
    
    if (this.store.has(key)) {
      const prev = this.store.get(key)!
      this.totalBytes -= prev.size
      this.store.delete(key)
    }
    
    this.evictIfNeeded(size)
    this.store.set(key, { blob, size })
    this.totalBytes += size
    this.listeners.get(key)?.forEach(listener => listener())
  }

  private retire(key: string, entry: InflightEntry): void {
    if (this.inflight.get(key) !== entry) return
    this.inflight.delete(key)
    try { entry.abort?.() } catch { /* A late completion is already detached. */ }
  }

  private consume(key: string, entry: InflightEntry, signal?: AbortSignal): Promise<Blob> {
    entry.consumers++
    if (!signal) return entry.promise
    return withAbortSignal(entry.promise, signal, () => {
      if (--entry.consumers) return
      // Responsive relayout can transfer the same image to a new row in
      // this commit. Give its next owner a chance to join the download.
      queueMicrotask(() => {
        if (!entry.consumers) this.retire(key, entry)
      })
    })
  }

  getOrFetch(key: string, fetcher: BlobFetcher, options: BlobRequest = {}): Promise<Blob> {
    const { cacheLimit = this.maxBytes, signal } = options
    if (signal?.aborted) return Promise.reject(signal.reason)
    const cached = this.get(key)
    if (cached) return Promise.resolve(cached)

    const existing = this.inflight.get(key)
    if (existing) return this.consume(key, existing, signal)

    let fetchResult: BlobFetchResult
    try {
      fetchResult = fetcher()
    } catch (error) {
      return Promise.reject(error)
    }
    const { promise, abort, prioritize } = isAbortableBlobFetchResult(fetchResult) ? fetchResult : { promise: fetchResult }

    // A refresh can retire a request and start a replacement with the same
    // path. Late responses must neither populate nor delete the new entry.
    const current = () => this.inflight.get(key)?.promise === wrappedPromise
    const wrappedPromise: Promise<Blob> = promise
      .then((blob) => {
        if (entry.consumers && current() && blob.size <= cacheLimit) this.set(key, blob)
        return blob
      })
      .finally(() => {
        if (current()) this.inflight.delete(key)
      })

    const entry: InflightEntry = { promise: wrappedPromise, abort, prioritize, consumers: 0 }
    this.inflight.set(key, entry)
    return this.consume(key, entry, signal)
  }

  async prefetch(key: string, fetcher: BlobFetcher, options: BlobRequest = {}): Promise<void> {
    if (this.store.has(key) || (!options.signal && this.inflight.has(key))) return
    try {
      await this.getOrFetch(key, fetcher, options)
    } catch {
      // Only the speculative caller ignores errors. A viewer sharing the
      // same download still receives its original error and retry action.
    }
  }

  clear(): void {
    for (const [key, entry] of this.inflight) this.retire(key, entry)
    this.store.clear()
    this.totalBytes = 0
  }

  evictPrefix(prefix: string): void {
    const norm = (() => {
      const p = prefix ? `/${prefix.replace(/^\/+/, '')}` : '/'
      if (p === '/') return '/'
      return p.replace(/\/+$/, '')
    })()

    const matches = (key: string): boolean => {
      const k = key.startsWith('/') ? key.replace(/\/+$/, '') : `/${key.replace(/\/+$/, '')}`
      if (norm === '/') return true
      return k === norm || k.startsWith(`${norm}/`)
    }

    for (const [key, entry] of Array.from(this.store.entries())) {
      if (matches(key)) {
        this.totalBytes -= entry.size
        this.store.delete(key)
      }
    }

    for (const [key, entry] of Array.from(this.inflight.entries())) {
      if (matches(key)) this.retire(key, entry)
    }

    if (this.totalBytes < 0) {
      this.totalBytes = 0
    }
  }
}

export const fileCache = new BlobLRUCache(60 * 1024 * 1024)

export const thumbCache = new BlobLRUCache(20 * 1024 * 1024)
