import { api } from '../../../api/client'
import { FetchError } from '../../../lib/fetcher'
import { mediaErrorFromUnknown, mediaErrorSummary } from '../../../lib/mediaResourceState'
import type { ImageMetadataResponse } from '../../../lib/types'
import { buildDisplayMetadataFromNormalized, normalizeMetadataRecord } from '../model/metadataCompare'

export const MAX_INSPECTOR_COMPARE_PATHS = 6

export interface CompareMetadataTargets {
  paths: string[]
  truncatedCount: number
}

export function resolveCompareMetadataTargets(
  compareReady: boolean,
  comparePaths: readonly string[],
): CompareMetadataTargets {
  if (!compareReady) return { paths: [], truncatedCount: 0 }
  const normalizedPaths = comparePaths.filter((path) => path !== '')
  const paths = normalizedPaths.slice(0, MAX_INSPECTOR_COMPARE_PATHS)
  return { paths, truncatedCount: normalizedPaths.length - paths.length }
}

export function readMetadataResponse(
  path: string,
  response: ImageMetadataResponse,
): Record<string, unknown> {
  const meta = response?.meta
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)
    || response.path !== path || !['png', 'jpeg', 'webp'].includes(response.format)) {
    throw new Error('Could not read metadata for this image.')
  }
  // Validate embedded JSON at the request boundary. A broken response must
  // settle as an error for this image without taking down the entire inspector.
  const normalized = normalizeMetadataRecord(meta)
  const info = meta.pil_info
  if (info && typeof info === 'object' && '_error' in info
    && !buildDisplayMetadataFromNormalized(normalized, false)) {
    throw new Error('Could not read file info for this image.')
  }
  return meta
}

export function metadataErrorMessage(error: unknown): string {
  const fallback = 'Could not load metadata.'
  if (error instanceof FetchError) {
    if (error.status === 415) return 'Metadata is available for PNG, JPEG and WebP images only.'
    if (error.status === 401 || error.status === 403) return 'You don’t have permission to read this image.'
    if (!error.body || typeof error.body !== 'object') return fallback
    return mediaErrorSummary(mediaErrorFromUnknown(error)) || fallback
  }
  if (error instanceof TypeError) return 'Could not reach the server.'
  return error instanceof Error && error.message ? error.message : fallback
}

// Keep one request per active image, shared by single and comparison views.
// Releasing the last observer cancels unfinished reads and drops cached data.
export function metadataQuery(scopeKey: string, path: string, enabled: boolean) {
  return {
    queryKey: ['inspector-metadata', scopeKey, path] as const,
    queryFn: async ({ signal }: { signal: AbortSignal }) =>
      readMetadataResponse(path, await api.getMetadata(path, signal)),
    enabled: enabled && !!path,
    // A local Lenslet server can still be reachable when the browser reports
    // offline. Let the request succeed or expose a retryable failure.
    networkMode: 'always' as const,
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
    structuralSharing: false,
  }
}
