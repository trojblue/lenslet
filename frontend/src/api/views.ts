import { queryOptions, type QueryClient } from '@tanstack/react-query'
import { FetchError } from '../lib/fetcher'
import type { SavedView, ViewsPayload } from '../lib/types'
import { api } from './client'

const queryKey = ['smart-folders'] as const
export const smartFoldersQuery = queryOptions({
  queryKey,
  queryFn: ({ signal }) => api.getViews(signal),
  retry: 1,
  staleTime: Infinity,
})

export async function refreshSmartFolders(client: QueryClient) {
  // Invalidation alone can reuse a first read that predates the notification.
  await client.cancelQueries({ queryKey })
  await client.invalidateQueries({ queryKey }, { cancelRefetch: false })
}

export async function saveSharedFolder(client: QueryClient, folder: SavedView) {
  const before = client.getQueryState<ViewsPayload>(queryKey)
  const confirmed = () => client.getQueryData<ViewsPayload>(queryKey)?.views.some(view => view.id === folder.id)
  let saved: ViewsPayload
  try {
    saved = await api.createView(folder)
  } catch (error) {
    if (error instanceof FetchError && error.status < 500) {
      if (error.status === 409) await refreshSmartFolders(client)
      throw error
    }
    // A lost response may still have saved this attempt on the server.
    if (!confirmed()) await refreshSmartFolders(client)
    if (!confirmed()) throw error
    return
  }

  const latest = client.getQueryState<ViewsPayload>(queryKey)
  if (!latest || confirmed()) return
  if (latest === before && latest.fetchStatus === 'idle') {
    client.setQueryData(queryKey, saved)
    return
  }
  // The POST snapshot may be stale. Join the live read. If it predates our
  // commit, confirm the missing entry even if our notification never arrives.
  const joining = latest.fetchStatus === 'fetching' && before?.fetchStatus !== 'fetching'
  await client.invalidateQueries({ queryKey }, { cancelRefetch: !joining })
  if (joining && !confirmed() && client.getQueryState(queryKey)?.status === 'success') {
    await client.invalidateQueries({ queryKey }, { cancelRefetch: false })
  }
}
