import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import { useMutation, useQuery, useQueryClient, type Query, type QueryClient } from '@tanstack/react-query'
import { api, requestHealthRefresh } from '../../api/client'
import type { TableSourceColumnsPayload } from '../../lib/types'
import { fileCache, previewCache, thumbCache } from '../../lib/blobCache'
import { FetchError, isImageColumnError } from '../../lib/fetcher'
import { confirmImageColumn, imagePublication, rejectedImageColumn, subscribeColumnRejection } from '../../lib/workspace'
import { thumbnailObjectUrlCache } from '../../features/browse/model/thumbnailObjectUrlCache'

export const tableSourceColumnsKey = ['table-source-columns'] as const
const sourceRefreshes = new WeakMap<QueryClient, Promise<void>>()

export async function refreshTableSourceColumns(client: QueryClient) {
  // A column change can arrive before the first options request completes.
  // Invalidating alone would reuse that request and accept its old column.
  await client.cancelQueries({ queryKey: tableSourceColumnsKey })
  const refresh = client.invalidateQueries({ queryKey: tableSourceColumnsKey })
  sourceRefreshes.set(client, refresh)
  try {
    await refresh
  } finally {
    if (sourceRefreshes.get(client) === refresh) sourceRefreshes.delete(client)
  }
}

// Health is refreshed on every source event and reconnect. A failed options
// request must not leave old images editable when the new column is known.
export function reconcileTableSourceColumn(
  client: QueryClient, column: string, bootColumn: string | null, sourceColumnId?: string | null,
  publication?: string | null,
) {
  const previous = client.getQueryData<TableSourceColumnsPayload>(tableSourceColumnsKey)
  // Compare each fresh report with the picker. An intervening switch may
  // already be on screen even when the last two health reports agree.
  if (previous && column === previous.current) {
    if (publication && previous.source_publication !== publication) {
      client.setQueryData(tableSourceColumnsKey, { ...previous, source_publication: publication })
    }
    return
  }
  // If the picker never loaded, health can still renew the publication
  // after a restart. The original boot report needs no second options read.
  if (!previous && column === bootColumn && (!publication || publication === imagePublication())) return
  client.setQueryData<TableSourceColumnsPayload>(tableSourceColumnsKey, {
    enabled: true,
    current: column,
    source_column_id: sourceColumnId,
    source_publication: publication,
    columns: previous?.columns.map((option) => ({
      ...option,
      selected: option.name === column,
    })) ?? [],
  })
  // The event already owns a fresh read, but a health-only update can
  // supersede the initial request. Seed the known column before refetching
  // so the picker retains both its focus and the correct source.
  if (!previous && !sourceRefreshes.has(client)) void client.invalidateQueries({ queryKey: tableSourceColumnsKey })
}

export function retireTableSource(client: QueryClient) {
  fileCache.clear()
  previewCache.clear()
  thumbCache.clear()
  thumbnailObjectUrlCache.clear()
  // Window and item queries get new session keys. Retire them without
  // fetching more pages of the previous gallery. Folder keys are shared.
  client.removeQueries({
    predicate: ({ queryKey: [name] }) => (
      name === 'folder-query' || name === 'folder-facets' || name === 'selection-window'
      || name === 'item' || name === 'item-detail' || name === 'search'
    ),
  })
  void client.resetQueries({
    predicate: ({ queryKey: [name] }) => (
      name === 'folder' || name === 'folder-fields' || name === 'folder-count' || name === 'embeddings'
    ),
  })
}

export async function switchTableSourceColumn(client: QueryClient, column: string) {
  const before = client.getQueryState(tableSourceColumnsKey)
  let next: TableSourceColumnsPayload
  try {
    next = await api.switchTableSourceColumn(column)
  } catch (error) {
    // The server may have committed before the reply was lost. Check the
    // live selection without repeating the write or showing a false failure.
    const selected = () => client.getQueryData<TableSourceColumnsPayload>(tableSourceColumnsKey)?.current
    if (selected() === column) return
    if (error instanceof FetchError && error.status < 500) {
      // A denial can apply to one image source or the whole session.
      if (error.status === 403) requestHealthRefresh()
      throw error
    }
    await refreshTableSourceColumns(client)
    if (selected() !== column) throw error
    requestHealthRefresh()
    return
  }
  const latest = client.getQueryState<TableSourceColumnsPayload>(tableSourceColumnsKey)
  if (before === latest) {
    if (latest?.fetchStatus === 'fetching') void client.cancelQueries({ queryKey: tableSourceColumnsKey })
    client.setQueryData(tableSourceColumnsKey, next)
    requestHealthRefresh()
  } else if (latest?.data?.current !== next.current) {
    // A source event may have started a newer read. Join it instead of
    // enabling the old selection or overwriting a peer's choice with our reply.
    await client.invalidateQueries({ queryKey: tableSourceColumnsKey }, { cancelRefetch: false })
  }
}

export function useTableSourceColumns(
  enabled: boolean,
  onStart: (column: string) => void,
  onError: (error: unknown) => void,
) {
  const client = useQueryClient()
  const { data, isFetching, isError, refetch } = useQuery({
    queryKey: tableSourceColumnsKey,
    queryFn: ({ signal }) => api.getTableSourceColumns(signal),
    enabled,
    staleTime: Infinity,
    retry: 1,
  })
  const rejected = useSyncExternalStore(subscribeColumnRejection, rejectedImageColumn, rejectedImageColumn)
  const recovering = useRef<Query[]>([])
  const checkColumn = useCallback(async (restart: boolean) => {
    // Join a peer refresh already in progress. Explicit Retry can replace
    // even an unfinished first request, which refetch alone would reuse.
    if (restart) {
      const previous = recovering.current
      recovering.current = []
      await client.cancelQueries({
        predicate: query => query.queryKey[0] === tableSourceColumnsKey[0] || previous.includes(query),
      })
    }
    const latest = await refetch({ cancelRefetch: false, throwOnError: true }).catch(() => null)
    const id = latest?.data?.source_column_id
    if (!id || id !== rejectedImageColumn()) return
    // A peer switched back before the check completed. Keep edits blocked
    // until the Inspector's rejected reads also agree with that column.
    const stale = { predicate: (query: Query) => isImageColumnError(query.state.error) }
    const activeReads = () => client.getQueryCache().findAll({ ...stale, type: 'active' })
    const reads = activeReads()
    recovering.current = reads
    await client.invalidateQueries(stale)
    if (reads !== recovering.current) return
    recovering.current = []
    if (!activeReads().length) confirmImageColumn(id)
  }, [client, refetch])
  useEffect(() => {
    if (rejected) void checkColumn(false)
  }, [checkColumn, rejected])
  const { mutate, isPending, error, reset } = useMutation({
    mutationFn: (column: string) => switchTableSourceColumn(client, column),
    retry: false,
    onError,
  })
  function change(column: string) {
    if (!column || column === data?.current || isPending) return
    onStart(column)
    mutate(column)
  }
  // Pending and failed must come from the same mutation snapshot. Publishing
  // the error separately can paint an enabled, idle picker between them.
  return {
    columns: enabled && data?.enabled ? data : null,
    rejected: rejected ? {
      message: isError ? 'Couldn’t load the image column.' : 'The image column changed.',
      onRetry: () => { void checkColumn(true) },
    } : null,
    loading: isFetching,
    loadFailed: isError,
    retryLoad: () => { void refetch({ cancelRefetch: false }) },
    switching: isPending,
    error,
    dismissError: error ? reset : undefined,
    change,
  }
}
