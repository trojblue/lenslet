import { useCallback, useMemo, useState } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import type { ConnectionStatus } from '../../api/client'
import type {
  HealthMode,
  HealthResponse,
  LaunchSessionPayload,
  PresenceEvent,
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
  current: string
  currentGalleryId: string
  itemPaths: string[]
  queryClient: QueryClient
  updateItemCaches: (payload: ItemCacheUpdatePayload, options?: ItemCacheUpdateOptions) => void
}

type UseAppPresenceSyncResult = {
  connectionStatus: ConnectionStatus
  connectionLabel: string
  presence: PresenceEvent | undefined
  editingCount: number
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
  current,
  currentGalleryId,
  itemPaths,
  queryClient,
  updateItemCaches,
}: UseAppPresenceSyncParams): UseAppPresenceSyncResult {
  const [presenceByGallery, setPresenceByGallery] = useState<Record<string, PresenceEvent>>({})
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

  const applyPresenceCounts = useCallback((counts: PresenceEvent[]) => {
    if (!counts.length) return
    setPresenceByGallery((prev) => {
      let changed = false
      const next = { ...prev }
      for (const count of counts) {
        const existing = prev[count.gallery_id]
        if (existing && existing.viewing === count.viewing && existing.editing === count.editing) {
          continue
        }
        next[count.gallery_id] = count
        changed = true
      }
      return changed ? next : prev
    })
  }, [])

  const clearPresenceScope = useCallback((galleryId: string | null) => {
    if (!galleryId) return
    setPresenceByGallery((prev) => {
      if (!(galleryId in prev)) return prev
      const next = { ...prev }
      delete next[galleryId]
      return next
    })
  }, [])

  const connectionStatus = useAppSyncEvents({
    // Boot health precedes browsing. Replay edits made before the stream opens.
    initialEventId: initialHealth.presence?.replay_newest_event_id ?? 0,
    initialEpoch: initialHealth.presence?.replay_epoch,
    queryClient,
    updateItemCaches,
    applyPresenceCounts,
    markRecentActivity,
    markRecentTouch,
    updateLastEdited,
  })

  usePresenceLeaseLifecycle({
    enabled: persistenceEnabled,
    currentGalleryId,
    connectionStatus,
    applyPresenceCounts,
    clearPresenceScope,
  })

  const presence = presenceByGallery[current]
  const editingCount = presence?.editing ?? 0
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
    presence,
    editingCount,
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
