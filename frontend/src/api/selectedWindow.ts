import { useMemo, useState } from 'react'
import { skipToken, useQuery } from '@tanstack/react-query'
import { browseEntityStore } from '../app/model/browseEntityStore'
import { api } from './client'
import { isImageColumnError, retryImageRead } from '../lib/fetcher'
import {
  analysisQueryKey, buildBrowseQueryRequest, semanticQueryRevision,
  type BrowseQueryOptions,
} from './folders'

type SelectionWindow = { identity: string; paths: string[] }

export function resolveSelectionWindow(
  previous: SelectionWindow | null,
  identity: string | null,
  selected: readonly string[] | null,
  loaded: readonly string[],
): SelectionWindow | null {
  // A score jump has no new generation until its first page arrives.
  // Keep the current lookup subscribed through that gap, including Escape.
  if (identity === null) return previous
  if (!selected?.length) return null
  const pending = new Set(selected)
  for (const path of loaded) pending.delete(path)
  const missing = Array.from(pending)
  if (!missing.length) return null
  if (previous?.identity === identity) {
    // Removing excluded paths or loading another page cannot add work.
    const requested = new Set(previous.paths)
    if (missing.every((path) => requested.has(path))) return previous
  }
  return { identity, paths: missing }
}

export async function fetchSelectedPaths(
  options: BrowseQueryOptions,
  paths: string[],
  queryRevision: number,
  signal: AbortSignal,
): Promise<Array<{ path: string; position: number }>> {
  const request = buildBrowseQueryRequest(options)
  const entityRequest = browseEntityStore.beginRequest(request.projection)
  const matches = []
  for (let start = 0; start < paths.length; start += request.limit) {
    const window_paths = paths.slice(start, start + request.limit)
    const { items, window_positions } = await api.queryFolder(
      { ...request, window_paths }, { signal, queryRevision },
    )
    signal.throwIfAborted()
    if (window_positions?.length !== items.length) throw new Error('Selection order unavailable')
    for (const [index, item] of items.entries()) {
      matches.push({ position: window_positions[index], item })
    }
  }
  matches.sort((a, b) => a.position - b.position)
  browseEntityStore.ingest(matches.map(({ item }) => item), entityRequest)
  return matches.map(({ item, position }) => ({ path: item.path, position }))
}

const EMPTY_WINDOW = { paths: [] as string[], positions: new Map<string, number>() }

// An anchored grid can have selected photos on either side of its loaded rows.
// Resolve only the missing paths, keeping their absolute positions
// using the same filter, score population, ordering and projected fields.
export function useSelectedWindow(
  options: BrowseQueryOptions,
  identity: string | null,
  selected: readonly string[] | null,
  loaded: readonly string[],
) {
  const [previous, setPrevious] = useState<SelectionWindow | null>(null)
  const request = useMemo(
    () => resolveSelectionWindow(previous, identity, selected, loaded),
    [previous, identity, selected, loaded],
  )
  if (previous !== request) setPrevious(request)
  const revision = request ? semanticQueryRevision(analysisQueryKey(options)) : 0
  const query = useQuery({
    queryKey: ['selection-window', request],
    queryFn: request
      ? ({ signal }) => fetchSelectedPaths(options, request.paths, revision, signal)
      : skipToken,
    gcTime: 0,
    staleTime: Infinity,
    retry: retryImageRead(1),
    refetchOnWindowFocus: false,
  })
  const matches = useMemo(() => {
    if (!request || !query.data) return EMPTY_WINDOW
    const remaining = new Set(selected)
    for (const path of loaded) remaining.delete(path)
    const positions = new Map<string, number>()
    for (const { path, position } of query.data) {
      if (remaining.has(path)) positions.set(path, position)
    }
    return { paths: Array.from(positions.keys()), positions }
  }, [loaded, selected, request, query.data])
  return {
    ...matches,
    pending: Boolean(request && (query.isPending || isImageColumnError(query.error))),
    failed: Boolean(request && query.isError && !isImageColumnError(query.error)),
    retry: query.refetch,
  }
}
