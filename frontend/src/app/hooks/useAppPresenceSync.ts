import { useLayoutEffect, useMemo } from 'react'
import { setLiveRemoteThumbnails } from '../../api/requestBudget'
import type { HealthResponse } from '../../lib/types'
import { buildRecentTouchesDisplay, recentUpdatePaths, usePresenceActivity } from '../presenceActivity'
import { getConnectionLabel, useAppSyncEvents } from './useAppSyncEvents'
import { useAppHealthPolling } from './useAppHealthPolling'
import { usePresenceLeaseLifecycle } from './usePresenceLeaseLifecycle'
import { formatTimestampLabel, useRecentEditState } from './useRecentEditState'

type UseAppPresenceSyncParams = {
  initialHealth: HealthResponse
  presentedGalleryId: string
  itemPaths: string[]
}

export function useAppPresenceSync({
  initialHealth,
  presentedGalleryId,
  itemPaths,
}: UseAppPresenceSyncParams) {
  const activity = usePresenceActivity(itemPaths)
  const edits = useRecentEditState()
  const health = useAppHealthPolling(initialHealth)

  const connectionStatus = useAppSyncEvents({
    // Boot health precedes browsing. Replay edits made before the stream opens.
    initialEventId: initialHealth.presence?.replay_newest_event_id ?? 0,
    initialEpoch: initialHealth.presence?.replay_epoch,
    markRecentActivity: activity.markRecentActivity,
    markRecentTouch: activity.markRecentTouch,
    updateLastEdited: edits.updateLastEdited,
  })

  const source = health.tableLaunchStatus?.media_source_kind
  useLayoutEffect(() => {
    if (connectionStatus !== 'live' || (source !== 'http' && source !== 's3')) return
    setLiveRemoteThumbnails(true)
    return () => setLiveRemoteThumbnails(false)
  }, [connectionStatus, source])

  const viewerCount = usePresenceLeaseLifecycle({
    enabled: health.persistenceEnabled,
    presentedGalleryId,
    connectionStatus,
  })

  const offViewPaths = useMemo(
    () => recentUpdatePaths(activity.offViewActivity),
    [activity.offViewActivity],
  )
  const recentTouchesDisplay = useMemo(
    () => buildRecentTouchesDisplay(activity.recentTouches, edits.lastEditedNow, formatTimestampLabel),
    [edits.lastEditedNow, activity.recentTouches],
  )

  return {
    connectionStatus,
    connectionLabel: getConnectionLabel(connectionStatus),
    viewerCount,
    recentEditActive: edits.recentEditActive,
    hasEdits: edits.hasEdits,
    lastEditedLabel: edits.lastEditedLabel,
    ...health,
    highlightedPaths: activity.highlightedPaths,
    onVisiblePathsChange: activity.onVisiblePathsChange,
    offViewPaths,
    recentTouchesDisplay,
    clearOffViewActivity: activity.clearOffViewActivity,
  }
}
