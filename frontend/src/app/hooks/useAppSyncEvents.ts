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
  observeSidecarUpdate,
  reviewInterruptedSaves,
  setSidecarQueryDataForPath,
  sidecarQueryKey,
  subscribeAnnotationSnapshots,
  updateItemDetailQueryDataForPath,
} from '../../api/items'
import type {
  AcceptedEventIdentity,
  LabelPersistenceState,
  Sidecar,
  StarRating,
} from '../../lib/types'
import { AnnotationReconciler, ItemQueryPathIndex, patchIndexedItemQueries } from '../model/appShellStateSync'
import { browseEntityStore, patchBrowseEntity } from '../model/browseEntityStore'
import type { RecentActivityKind } from '../presenceActivity'
import { refreshTableSourceColumns } from './useTableSourceColumns'
import { refreshSmartFolders } from '../../api/views'

const FIELD_SCHEMA_REFRESH_DEBOUNCE_MS = 250
const PERSISTENCE_REPAIR_RETRY_DELAYS_MS = [250, 500, 1000, 2000, 4000] as const

type LiveSidecar = Sidecar & { acceptedEvent?: AcceptedEventIdentity }

export function createFieldSchemaRefreshScheduler(
  refresh: () => void,
  delayMs = FIELD_SCHEMA_REFRESH_DEBOUNCE_MS,
): { schedule: () => void; cancel: () => void } {
  let timer: ReturnType<typeof globalThis.setTimeout> | null = null
  return {
    schedule: () => {
      if (timer !== null) globalThis.clearTimeout(timer)
      timer = globalThis.setTimeout(() => {
        timer = null
        refresh()
      }, delayMs)
    },
    cancel: () => {
      if (timer !== null) globalThis.clearTimeout(timer)
      timer = null
    },
  }
}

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
  markRecentActivity: (path: string, eventType: RecentActivityKind, eventId: number | null) => void
  markRecentTouch: (path: string, eventType: RecentActivityKind, updatedAt?: string | null) => void
  updateLastEdited: (updatedAt?: string | null) => void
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
  updateLastEdited,
}: UseAppSyncEventsParams): ConnectionStatus {
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('idle')
  const queryClient = useQueryClient()
  // Keep the mutation history and index together across stream reconnects.
  const sync = useRef<ReturnType<typeof annotationSync>>()
  if (sync.current?.client !== queryClient) sync.current = annotationSync(queryClient)
  const { index, reconciler } = sync.current
  useEffect(() => index.subscribe(queryClient), [index, queryClient])

  useEffect(() => {
    const fieldSchemaRefresh = createFieldSchemaRefreshScheduler(() => {
      void queryClient.invalidateQueries({
        queryKey: ['folder-fields'],
        refetchType: 'active',
      })
    })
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

    const mutationIdentity = (
      payload: { mutation_id?: string; path: string; version?: number; updated_at?: string },
      eventType: RecentActivityKind,
      eventId: number | null,
    ): string => payload.mutation_id
      || `${eventType}:event:${eventId ?? `${payload.path}:${payload.version ?? 0}:${payload.updated_at ?? ''}`}`

    const applyItemUpdate = (
      payload: {
        path: string
        tags?: string[]
        notes?: string
        star?: StarRating | null
        table_fields?: Sidecar['table_fields']
        version?: number
        updated_at?: string
        updated_by?: string
        mutation_id?: string
        changed_fields?: string[]
        metrics?: Record<string, number | null>
        accepted_event?: AcceptedEventIdentity | null
        persistence?: 'pending' | 'saved'
        durable_watermark?: AcceptedEventIdentity
      },
      eventId: number | null,
    ) => {
      // A successful PATCH can reach us before an older peer event. Keep
      // the event position with this photo's cache entry. A different server
      // session can legitimately start its numbering over.
      const existing = queryClient.getQueryData<LiveSidecar>(sidecarQueryKey(payload.path))
      const event = payload.accepted_event
      if (event && existing?.acceptedEvent?.boot_epoch === event.boot_epoch
        && existing.acceptedEvent.event_id >= event.event_id) return
      const accepted = reconciler.accept({
        mutationId: mutationIdentity(payload, 'item-updated', eventId),
        changedFields: payload.changed_fields ?? ['unknown'],
        item: {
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
        ...existing,
        acceptedEvent: event ?? existing?.acceptedEvent,
        v: 1,
        tags: payload.tags ?? [],
        notes: payload.notes ?? '',
        star: payload.star ?? null,
        table_fields: payload.table_fields === undefined ? existing?.table_fields : payload.table_fields,
        version: payload.version ?? 1,
        updated_at: payload.updated_at ?? '',
        updated_by: payload.updated_by ?? 'server',
      }
      setSidecarQueryDataForPath(queryClient, payload.path, sidecar)
      // Only complete, server-issued annotation events can acknowledge a
      // submission. Defaults for display must never retire a missing field.
      const receipt = event && payload.mutation_id && payload.durable_watermark && payload.persistence
        && payload.version !== undefined && payload.notes !== undefined && payload.tags && payload.star !== undefined
        ? {
          mutation_id: payload.mutation_id, accepted_event: event, persistence: payload.persistence,
          durable_watermark: payload.durable_watermark,
        } : undefined
      observeSidecarUpdate(payload.path, sidecar, receipt)
      // A read can refresh the revision without editing the photo.
      if (eventId === null && payload.changed_fields?.length === 0) return
      if ((eventId !== null || payload.mutation_id) && !isLocalSidecarMutation(payload.mutation_id)) {
        markRecentActivity(payload.path, 'item-updated', eventId)
      }
      markRecentTouch(payload.path, 'item-updated', payload.updated_at)
      updateLastEdited(payload.updated_at)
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
      if (evt.type === 'presence') return

      const path = evt.data?.path
      if (!path) return

      if (evt.type === 'item-updated') {
        const payload = evt.data
        applyItemUpdate({ ...payload, path }, evt.id)
      } else if (evt.type === 'metrics-updated') {
        const payload = evt.data
        const accepted = reconciler.accept({
          mutationId: mutationIdentity(payload, 'metrics-updated', evt.id),
          changedFields: payload.changed_fields ?? ['unknown'],
          item: { path, metrics: payload.metrics },
          replaceMutableMetrics: true,
        })
        if (!accepted) return
        if (payload.accepted_event && payload.durable_watermark) {
          labelPersistenceTracker.observeAccepted(
            path,
            payload.accepted_event,
            payload.persistence ?? 'pending',
            payload.durable_watermark,
          )
        }
        fieldSchemaRefresh.schedule()
        markRecentActivity(path, 'metrics-updated', evt.id)
        markRecentTouch(path, 'metrics-updated', payload.updated_at)
        updateLastEdited(payload.updated_at)
      }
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
      fieldSchemaRefresh.cancel()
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
    updateLastEdited,
  ])

  return connectionStatus
}
