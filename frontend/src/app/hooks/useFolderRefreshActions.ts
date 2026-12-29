import { useCallback, useState } from 'react'
import { isCancelledError, type QueryClient } from '@tanstack/react-query'
import { api } from '../../api/client'
import { fileCache, previewCache, thumbCache } from '../../lib/blobCache'
import { getParentPath, sanitizePath } from '../../lib/paths'
import { thumbnailObjectUrlCache } from '../../features/browse/model/thumbnailObjectUrlCache'
import { useLatestRef } from '../../shared/hooks/useLatestRef'

type UseFolderRefreshActionsParams = {
  current: string
  refreshEnabled: boolean
  queryClient: QueryClient
  invalidateFolderSessionSubtree: (path: string, preserve: string) => void
  resetScope: () => void
  onActionStart?: () => void
  onActionError?: (action: string, error: unknown) => void
}

type UseFolderRefreshActionsResult = {
  headerRefreshBusy: boolean
  refreshFolderPath: (path: string) => Promise<void>
  handlePullRefreshFolders: () => Promise<void>
  handleHeaderRefresh: () => Promise<void>
}

function normalizeRefreshPath(path: string): string {
  const safe = sanitizePath(path || '/')
  return safe === '' ? '/' : safe
}

function containsFolder(parent: string, path: string): boolean {
  return parent === '/' || path === parent || path.startsWith(`${parent}/`)
}

function overlapsFolder(path: string, target: string): boolean {
  return containsFolder(target, path) || containsFolder(path, target)
}

export function shouldRefreshFolderQuery(queryKey: readonly unknown[], target: string): boolean {
  const [kind, path, scope] = queryKey
  if (typeof path !== 'string') return false
  if (kind === 'folder-count' || (kind === 'folder' && scope === 'recursive')) {
    return overlapsFolder(path, target)
  }
  // An unopened folder's disclosure comes from its parent's child list.
  if (kind === 'folder' && scope === 'count' && path === getParentPath(target)) return true
  return kind === 'folder' && containsFolder(target, path)
}

export function useFolderRefreshActions({
  current,
  refreshEnabled,
  queryClient,
  invalidateFolderSessionSubtree,
  resetScope,
  onActionStart,
  onActionError,
}: UseFolderRefreshActionsParams): UseFolderRefreshActionsResult {
  const [headerRefreshBusy, setHeaderRefreshBusy] = useState(false)
  const currentRef = useLatestRef(current)

  const refreshFolderPath = useCallback(async (path: string) => {
    if (!refreshEnabled) return
    const target = normalizeRefreshPath(path)
    await api.refreshFolder(target)
    invalidateFolderSessionSubtree(target, currentRef.current)
    thumbCache.evictPrefix(target)
    thumbnailObjectUrlCache.evictPrefix(target)
    fileCache.evictPrefix(target)
    previewCache.evictPrefix(target)

    // The gallery includes descendants. A single new generation refreshes its
    // pages, facet queries and off-page selection together.
    if (overlapsFolder(currentRef.current, target)) {
      resetScope()
    }
    try {
      await queryClient.invalidateQueries({
        predicate: ({ queryKey }) => shouldRefreshFolderQuery(queryKey, target),
      }, { throwOnError: true })
    } catch (error) {
      if (!isCancelledError(error)) throw error
    }
  }, [
    currentRef,
    invalidateFolderSessionSubtree,
    queryClient,
    refreshEnabled,
    resetScope,
  ])

  const handlePullRefreshFolders = useCallback(async () => {
    if (!refreshEnabled) return
    onActionStart?.()
    try {
      await refreshFolderPath(current)
    } catch (err) {
      onActionError?.('Refresh folder failed', err)
    }
  }, [current, onActionError, onActionStart, refreshEnabled, refreshFolderPath])

  const handleHeaderRefresh = useCallback(async () => {
    if (!refreshEnabled || headerRefreshBusy) return
    setHeaderRefreshBusy(true)
    onActionStart?.()
    try {
      await refreshFolderPath('/')
    } catch (err) {
      onActionError?.('Refresh root folder failed', err)
    } finally {
      setHeaderRefreshBusy(false)
    }
  }, [headerRefreshBusy, onActionError, onActionStart, refreshEnabled, refreshFolderPath])

  return {
    headerRefreshBusy,
    refreshFolderPath,
    handlePullRefreshFolders,
    handleHeaderRefresh,
  }
}
