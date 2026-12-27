import { useQuery } from '@tanstack/react-query'
import { api } from './client'
import { retryImageRead } from '../lib/fetcher'
import { usePollingEnabled } from './polling'
import type { BrowseSearchResultsPayload } from '../lib/types'

export const searchQueryKey = (q: string, path: string) => ['search', q, path] as const
const FALLBACK_REFETCH_INTERVAL = 20_000
const ROOT_SCOPE_PATH = '/'

export type CanonicalSearchRequest = {
  q: string
  path: string
}

export function normalizeSearchQuery(query: string): string {
  return query.trim().replace(/\s+/g, ' ')
}

export function normalizeSearchScopePath(path: string): string {
  // Rooted paths come from the gallery. Spaces can be part of the folder name.
  const scope = path.startsWith(ROOT_SCOPE_PATH) ? path : path.trim()
  return scope.startsWith(ROOT_SCOPE_PATH) ? scope : `${ROOT_SCOPE_PATH}${scope}`
}

export function buildCanonicalSearchRequest(query: string, path: string): CanonicalSearchRequest | null {
  const normalizedQuery = normalizeSearchQuery(query)
  if (!normalizedQuery) return null
  return {
    q: normalizedQuery,
    path: normalizeSearchScopePath(path),
  }
}

function parseSearchQueryKey(queryKey: readonly unknown[] | undefined): CanonicalSearchRequest | null {
  if (!Array.isArray(queryKey)) return null
  if (queryKey[0] !== 'search') return null
  if (typeof queryKey[1] !== 'string') return null
  if (typeof queryKey[2] !== 'string') return null
  return buildCanonicalSearchRequest(queryKey[1], queryKey[2])
}

export function shouldKeepSearchPlaceholderData(
  previousQueryKey: readonly unknown[] | undefined,
  nextRequest: CanonicalSearchRequest | null,
): boolean {
  if (!nextRequest) return false
  const previousRequest = parseSearchQueryKey(previousQueryKey)
  if (!previousRequest) return false
  // Preserve old rows only while staying in the same scoped search context.
  return previousRequest.path === nextRequest.path
}

export function useSearch(q: string, path: string) {
  const pollingEnabled = usePollingEnabled()
  const request = buildCanonicalSearchRequest(q, path)
  const queryKey = searchQueryKey(request?.q ?? '', request?.path ?? normalizeSearchScopePath(path))
  return useQuery({
    enabled: request !== null,
    queryKey,
    queryFn: (): Promise<BrowseSearchResultsPayload> => {
      if (!request) return Promise.resolve({ items: [] })
      return api.search(request.q, request.path)
    },
    staleTime: 3_000,
    gcTime: 60_000,
    placeholderData: (prev, previousQuery) => {
      if (!shouldKeepSearchPlaceholderData(previousQuery?.queryKey, request)) return undefined
      return prev
    },
    retry: retryImageRead(1),
    refetchInterval: pollingEnabled ? FALLBACK_REFETCH_INTERVAL : false,
    refetchIntervalInBackground: pollingEnabled,
  })
}
