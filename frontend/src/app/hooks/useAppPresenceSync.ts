import { useLayoutEffect, useMemo } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import { setLiveRemoteThumbnails } from '../../api/requestBudget'
import type { ConnectionStatus } from '../../api/client'
import type {
  HealthMode,
  HealthResponse,
  LaunchSessionPayload,
  TableLaunchStatusPayload,
} from '../../lib/types'
import {
  recentUpdatePaths,
  buildRecentTouchesDisplay,
  usePresenceActivity,
  type RecentTouchDisplay,
} from '../presenceActivity'
import type { HealthIndexing } from './healthIndexing'
import { getConnectionLabel, useAppSyncEvents } from './useAppSyncEvents'
import { useAppHealthPolling } from './useAppHealthPolling'
import { usePresenceLeaseLifecycle } from './usePresenceLeaseLifecycle'
import { useRecentEditState } from './useRecentEditState'
import type { ItemCacheUpdateOptions, ItemCacheUpdatePayload } from '../model/appShellStateSync'

type UseAppPresenceSyncParams = {
  initialHealth: HealthResponse
  presentedGalleryId: string
  itemPaths: string[]
  queryClient: QueryClient
  updateItemCaches: (payload: ItemCacheUpdatePayload, options?: ItemCacheUpdateOptions) => void
}

type UseAppPresenceSyncResult = {
  connectionStatus: ConnectionStatus
  connectionLabel: string
  viewerCount: number | undefined
  recentEditActive: boolean
  hasEdits: boolean
  lastEditedLabel: string
  persistenceEnabled: boolean
  healthMode: HealthMode | null
  refreshEnabled: boolean
  indexing: HealthIndexing | null
  tableLaunchStatus: TableLaunchStatusPayload | null
  launchSession: LaunchSessionPayload | null
  highlightedPaths: Map<string, string>
  onVisiblePathsChange: (paths: Set<string>) => void
  offViewPaths: string[]
  recentTouchesDisplay: RecentTouchDisplay[]
  clearOffViewActivity: () => void
}

export function useAppPresenceSync({
  initialHealth,
  presentedGalleryId,
  itemPaths,
  queryClient,
  updateItemCaches,
}: UseAppPresenceSyncParams): UseAppPresenceSyncResult {
  const {
    offViewActivity,
    recentTouches,
    highlightedPaths,
    onVisiblePathsChange,
    markRecentActivity,
    markRecentTouch,
    clearOffViewActivity,
  } = usePresenceActivity(itemPaths)
  const {
    recentEditActive,
    hasEdits,
    lastEditedNow,
    lastEditedLabel,
    updateLastEdited,
    formatTimestampLabel,
  } = useRecentEditState()
  const {
    persistenceEnabled,
    healthMode,
    refreshEnabled,
    indexing,
    tableLaunchStatus,
    launchSession,
  } = useAppHealthPolling(initialHealth)

  const connectionStatus = useAppSyncEvents({
    // Boot health precedes browsing. Replay edits made before the stream opens.
    initialEventId: initialHealth.presence?.replay_newest_event_id ?? 0,
    initialEpoch: initialHealth.presence?.replay_epoch,
    queryClient,
    updateItemCaches,
    markRecentActivity,
    markRecentTouch,
    updateLastEdited,
  })

  const source = tableLaunchStatus?.media_source_kind
  useLayoutEffect(() => {
    if (connectionStatus !== 'live' || (source !== 'http' && source !== 's3')) return
    setLiveRemoteThumbnails(true)
    return () => setLiveRemoteThumbnails(false)
  }, [connectionStatus, source])

  const viewerCount = usePresenceLeaseLifecycle({
    enabled: persistenceEnabled,
    presentedGalleryId,
    connectionStatus,
  })

  const connectionLabel = useMemo(() => getConnectionLabel(connectionStatus), [connectionStatus])

  const offViewPaths = useMemo(
    () => recentUpdatePaths(offViewActivity),
    [offViewActivity],
  )
  const recentTouchesDisplay = useMemo(
    () => buildRecentTouchesDisplay(recentTouches, lastEditedNow, formatTimestampLabel),
    [lastEditedNow, recentTouches],
  )

  return {
    connectionStatus,
    connectionLabel,
    viewerCount,
    recentEditActive,
    hasEdits,
    lastEditedLabel,
    persistenceEnabled,
    healthMode,
    refreshEnabled,
    indexing,
    tableLaunchStatus,
    launchSession,
    highlightedPaths,
    onVisiblePathsChange,
    offViewPaths,
    recentTouchesDisplay,
    clearOffViewActivity,
  }
}
