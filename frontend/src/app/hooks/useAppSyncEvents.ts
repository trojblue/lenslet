import { useEffect, useRef, useState } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import {
  api,
  connectEvents,
  disconnectEvents,
  requestHealthRefresh,
  subscribeEvents,
  subscribeEventStatus,
  type ConnectionStatus,
  type SyncEvent,
} from '../../api/client'
import {
  labelPersistenceTracker,
  subscribeLabelPersistenceRefresh,
} from '../../api/labelPersistence'
import {
  itemDetailQueryKey,
  isLocalSidecarMutation,
  observeAcceptance,
  observeSidecarUpdate,
  reviewInterruptedSaves,
  setSidecarQueryDataForPath,
  sidecarQueryKey,
  subscribeAnnotationSnapshots,
  updateItemDetailQueryDataForPath,
} from '../../api/items'
import type {
  ItemUpdatedEvent,
  LabelPersistenceState,
  Sidecar,
} from '../../lib/types'
import { AnnotationReconciler, ItemQueryPathIndex, patchIndexedItemQueries } from '../model/appShellStateSync'
import { browseEntityStore, patchBrowseEntity } from '../model/browseEntityStore'
import { refreshTableSourceColumns } from './useTableSourceColumns'
import { refreshSmartFolders } from '../../api/views'

const PERSISTENCE_REPAIR_RETRY_DELAYS_MS = [250, 500, 1000, 2000, 4000] as const

type LiveSidecar = Sidecar & { bootEpoch: string | null; lastEventId?: number }

export function createBoundedRetryScheduler(
  retry: () => void,
  delays: readonly number[] = PERSISTENCE_REPAIR_RETRY_DELAYS_MS,
): { schedule: () => void; reset: () => void; cancel: () => void } {
  let attempt = 0
  let timer: ReturnType<typeof globalThis.setTimeout> | null = null
  const clear = () => {
    if (timer !== null) globalThis.clearTimeout(timer)
    timer = null
  }
  return {
    schedule: () => {
      if (timer !== null || attempt >= delays.length) return
      const delay = delays[attempt]
      attempt += 1
      timer = globalThis.setTimeout(() => {
        timer = null
        retry()
      }, delay)
    },
    reset: () => {
      clear()
      attempt = 0
    },
    cancel: () => {
      clear()
      attempt = delays.length
    },
  }
}

type UseAppSyncEventsParams = {
  initialEventId: number
  initialEpoch?: string
  markRecentActivity: (path: string, eventId: number | null) => void
  markRecentTouch: (path: string, updatedAt?: string | null) => void
}

export function getConnectionLabel(status: ConnectionStatus): string {
  switch (status) {
    case 'live':
      return 'Live'
    case 'reconnecting':
      return 'Reconnecting…'
    case 'offline':
      return 'Offline'
    case 'connecting':
    case 'idle':
    default:
      return 'Connecting…'
  }
}

function annotationSync(client: QueryClient) {
  const index = new ItemQueryPathIndex()
  const reconciler = new AnnotationReconciler(client, (payload, options) => {
    browseEntityStore.patch(payload, options)
    updateItemDetailQueryDataForPath(client, payload.path, current =>
      current && patchBrowseEntity(current, payload, options),
    )
    patchIndexedItemQueries(client, index, payload, options)
  })
  return { client, index, reconciler }
}

export function useAppSyncEvents({
  initialEventId,
  initialEpoch,
  markRecentActivity,
  markRecentTouch,
}: UseAppSyncEventsParams): ConnectionStatus {
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('idle')
  const queryClient = useQueryClient()
  // Keep the mutation history and index together across stream reconnects.
  const sync = useRef<ReturnType<typeof annotationSync>>()
  if (sync.current?.client !== queryClient) sync.current = annotationSync(queryClient)
  const { index, reconciler } = sync.current
  useEffect(() => index.subscribe(queryClient), [index, queryClient])

  useEffect(() => {
    let active = true
    let reconnectStateRequest = 0
    const persistenceRepairRetry = createBoundedRetryScheduler(() => {
      void refreshPersistenceStatus()
    })

    const applyPersistenceStatus = async (
      status: LabelPersistenceState,
      source: 'sync' | 'event',
    ) => {
      const repairs = labelPersistenceTracker.observeStatus(status, source)
      const current = () => active && labelPersistenceTracker.snapshot().bootEpoch === status.boot_epoch
      if (!repairs.length || !current()) return
      const invalidations = repairs.flatMap(({ path }) => [
        queryClient.invalidateQueries({
          queryKey: sidecarQueryKey(path),
          refetchType: 'active',
        }, { throwOnError: true }),
        queryClient.invalidateQueries({
          queryKey: itemDetailQueryKey(path),
          refetchType: 'active',
        }, { throwOnError: true }),
      ])
      await Promise.all([...invalidations, reconciler.reconcileAll()])
      if (current()) await reviewInterruptedSaves(queryClient, repairs, status.boot_epoch)
      if (current()) labelPersistenceTracker.acknowledgeRepairs(repairs)
    }

    const refreshPersistenceStatus = async () => {
      reconnectStateRequest += 1
      const requestId = reconnectStateRequest
      try {
        const status = await api.getSyncState()
        if (!active || requestId !== reconnectStateRequest) return
        await applyPersistenceStatus(status, 'sync')
        persistenceRepairRetry.reset()
      } catch {
        if (active) persistenceRepairRetry.schedule()
      }
    }

    const applyItemUpdate = (payload: Partial<ItemUpdatedEvent> & { path: string }, eventId: number | null) => {
      // A GET, conflict or PATCH can overtake the event stream. Compare
      // revisions only within this server run. A restart can restore an
      // earlier version of the same photo.
      const existing = queryClient.getQueryData<LiveSidecar>(sidecarQueryKey(payload.path))
      const event = payload.accepted_event
      const bootEpoch = event?.boot_epoch ?? labelPersistenceTracker.snapshot().bootEpoch
      const previous = existing?.bootEpoch === bootEpoch ? existing : undefined
      const superseded = event && (
        (previous?.lastEventId ?? -1) >= event.event_id
        || (payload.version !== undefined && payload.version < Math.max(
          previous?.version ?? 0,
          browseEntityStore.versionAt(payload.path, event.boot_epoch) ?? 0,
        ))
      )
      const mutationId = payload.mutation_id || (eventId === null
        ? `read:${bootEpoch}:${payload.path}:${payload.version}:${payload.updated_at}`
        : `event:${bootEpoch}:${eventId}`)
      const accepted = reconciler.accept({
        mutationId,
        changedFields: payload.changed_fields ?? ['unknown'],
        item: superseded ? undefined : {
          path: payload.path,
          version: payload.version,
          star: payload.star ?? null,
          metrics: payload.metrics,
          notes: payload.notes ?? '',
          tags: payload.tags,
        },
        replaceMutableMetrics: payload.metrics !== undefined,
      })
      if (!accepted) return
      if (payload.accepted_event && payload.durable_watermark) {
        labelPersistenceTracker.observeAccepted(
          payload.path,
          payload.accepted_event,
          payload.persistence ?? 'pending',
          payload.durable_watermark,
        )
      }
      const sidecar: LiveSidecar = {
        bootEpoch,
        lastEventId: event?.event_id ?? previous?.lastEventId,
        v: 1,
        tags: payload.tags ?? [],
        notes: payload.notes ?? '',
        star: payload.star ?? null,
        version: payload.version ?? 1,
        updated_at: payload.updated_at ?? '',
        updated_by: payload.updated_by ?? 'server',
      }
      // Only complete, server-issued annotation events can acknowledge a
      // submission. Defaults for display must never retire a missing field.
      const receipt = event && payload.mutation_id && payload.durable_watermark && payload.persistence
        && payload.version !== undefined && payload.notes !== undefined && payload.tags && payload.star !== undefined
        ? {
          mutation_id: payload.mutation_id, accepted_event: event, persistence: payload.persistence,
          durable_watermark: payload.durable_watermark,
        } : undefined
      if (superseded) {
        // A lost PATCH response can leave this as the only receipt for
        // our save. It must not replace a newer note or resolve its draft.
        if (receipt && isLocalSidecarMutation(receipt.mutation_id)) {
          observeAcceptance(payload.path, { ...receipt, sidecar })
        }
        return
      }
      setSidecarQueryDataForPath(queryClient, payload.path, sidecar)
      observeSidecarUpdate(payload.path, sidecar, receipt)
      // A read can refresh the revision without editing the photo.
      if (eventId === null && payload.changed_fields?.length === 0) return
      if ((eventId !== null || payload.mutation_id) && !isLocalSidecarMutation(payload.mutation_id)) {
        markRecentActivity(payload.path, eventId)
      }
      markRecentTouch(payload.path, payload.updated_at)
    }

    const offSnapshots = subscribeAnnotationSnapshots(({ path, sidecar, mutationId, acceptedEvent, changedFields }) => {
      applyItemUpdate({
        ...sidecar,
        path,
        mutation_id: mutationId,
        accepted_event: acceptedEvent,
        changed_fields: changedFields,
      }, null)
    })

    // A restart or a gap in replay can affect any loaded photo, including
    // cached windows. The ordinary open handler refreshes views and health.
    const snapshotRetry = createBoundedRetryScheduler(() => void refreshSnapshot())
    const refreshSnapshot = async () => {
      try {
        const reads = ['item', 'item-detail', 'selection-window', 'folder-fields', 'search']
        await Promise.all([
          reconciler.reconcileAll(),
          ...reads.map(async name => {
            const filter = { queryKey: [name] }
            await queryClient.cancelQueries(filter)
            await queryClient.invalidateQueries(filter, { throwOnError: true })
          }),
        ])
        if (active) snapshotRetry.reset()
      } catch {
        if (active) snapshotRetry.schedule()
      }
    }

    connectEvents(initialEventId, initialEpoch)
    const offEvents = subscribeEvents((evt: SyncEvent) => {
      if (evt.type === 'sync-required') {
        void refreshSnapshot()
        return
      }
      if (evt.type === 'views-updated') {
        void refreshSmartFolders(queryClient)
        return
      }
      if (evt.type === 'table-source') {
        void refreshTableSourceColumns(queryClient)
        requestHealthRefresh()
        return
      }
      if (evt.type === 'persistence') {
        void applyPersistenceStatus(evt.data, 'event').then(
          persistenceRepairRetry.reset,
          persistenceRepairRetry.schedule,
        )
        return
      }
      if (evt.type === 'item-updated' && evt.data.path) applyItemUpdate(evt.data, evt.id)
    })
    let reconnecting = false
    const offStatus = subscribeEventStatus((status) => {
      setConnectionStatus(status)
      if (status === 'reconnecting' || status === 'offline') reconnecting = true
      if (status === 'live') {
        if (reconnecting) void refreshTableSourceColumns(queryClient)
        // A first read can predate subscription. Replay also has a bounded
        // window, so reconcile the snapshot when a stream becomes live.
        void refreshSmartFolders(queryClient)
        reconnecting = false
        void refreshPersistenceStatus()
        requestHealthRefresh()
      }
    })
    const offPersistenceRefresh = subscribeLabelPersistenceRefresh(() => {
      void refreshPersistenceStatus()
    })
    return () => {
      active = false
      reconnectStateRequest += 1
      persistenceRepairRetry.cancel()
      snapshotRetry.cancel()
      offSnapshots()
      offEvents()
      offStatus()
      offPersistenceRefresh()
      disconnectEvents()
    }
  }, [
    initialEventId,
    initialEpoch,
    markRecentActivity,
    markRecentTouch,
    queryClient,
    reconciler,
  ])

  return connectionStatus
}
