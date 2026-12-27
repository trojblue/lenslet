import { useEffect, useRef } from 'react'
import { api, dispatchPresenceLeave, type ConnectionStatus } from '../../api/client'
import type { PresenceEvent } from '../../lib/types'
import { FetchError } from '../../lib/fetcher'
import { PRESENCE_HEARTBEAT_MS, PRESENCE_MOVE_COALESCE_MS } from '../../lib/constants'
import { useLatestRef } from '../../shared/hooks/useLatestRef'

type Lease = { galleryId: string; id: string }

type UsePresenceLeaseLifecycleParams = {
  enabled: boolean
  currentGalleryId: string
  connectionStatus: ConnectionStatus
  applyPresenceCounts: (counts: PresenceEvent[]) => void
  clearPresenceScope: (galleryId: string | null) => void
}

function presenceErrorCode(error: unknown): string | null {
  if (!(error instanceof FetchError)) return null
  const body = error.body
  if (!body || typeof body !== 'object' || !('error' in body)) return null
  return typeof body.error === 'string' ? body.error : null
}

async function syncLease(galleryId: string, lease: Lease | null, isCurrent: () => boolean) {
  const join = async (id?: string) => {
    const joined = await api.joinPresence(galleryId, id)
    return { lease: { galleryId: joined.gallery_id, id: joined.lease_id }, counts: [joined] }
  }
  if (!lease) return join()

  try {
    if (lease.galleryId === galleryId) return await join(lease.id)
    const result = await api.movePresence(lease.galleryId, galleryId, lease.id)
    return {
      lease: { galleryId: result.to_scope.gallery_id, id: result.lease_id },
      counts: [result.from_scope, result.to_scope],
    }
  } catch (error) {
    if (!isCurrent()) throw error
    const code = presenceErrorCode(error)
    if (code === 'invalid_lease') return join()
    if (code === 'scope_mismatch') return join(lease.id)
    throw error
  }
}

type PresenceSession = {
  move: () => void
  refresh: () => void
  disconnect: () => void
}

export function usePresenceLeaseLifecycle({
  enabled, currentGalleryId, connectionStatus, applyPresenceCounts, clearPresenceScope,
}: UsePresenceLeaseLifecycleParams): void {
  const gallery = useLatestRef(currentGalleryId)
  const session = useRef<PresenceSession | null>(null)

  // The lease belongs to the page. Folder changes move the current lease and
  // share a single in-flight request with reconnects and heartbeat renewals.
  useEffect(() => {
    if (!enabled) return
    let lease: Lease | null = null
    let timer: number | undefined
    let target = gallery.current
    let generation = 0
    let active = true
    let inFlight: string | null = null
    let queued = false

    async function refresh() {
      if (!active) return
      if (inFlight) {
        queued = true
        return
      }
      const started = generation
      const isCurrent = () => started === generation
      const previous = lease
      inFlight = target
      try {
        const next = await syncLease(target, previous, isCurrent)
        if (!isCurrent()) {
          // A join can finish after pagehide, before the page knows the ID
          // to release. A restored page will replace it with its own join.
          if (!active && previous?.id !== next.lease.id) {
            dispatchPresenceLeave(next.lease.galleryId, next.lease.id)
          }
          return
        }
        lease = next.lease
        applyPresenceCounts(next.counts)
      } catch {
        // A reconnect or heartbeat will retry this best-effort update.
      } finally {
        inFlight = null
        if (queued) {
          queued = false
          if (lease?.galleryId !== target) void refresh()
        }
      }
    }

    function move() {
      if (target === gallery.current) return
      target = gallery.current
      window.clearTimeout(timer)
      if (!active) return
      timer = window.setTimeout(() => {
        if (inFlight || lease?.galleryId !== target) void refresh()
      }, PRESENCE_MOVE_COALESCE_MS)
    }

    function leave() {
      active = false
      generation++
      queued = false
      window.clearTimeout(timer)
      if (lease) {
        dispatchPresenceLeave(lease.galleryId, lease.id, inFlight)
        clearPresenceScope(lease.galleryId)
        lease = null
      }
    }

    function restore() {
      if (active) return
      active = true
      void refresh()
    }

    session.current = { move, refresh, disconnect: () => clearPresenceScope(lease?.galleryId ?? null) }
    const heartbeat = window.setInterval(refresh, PRESENCE_HEARTBEAT_MS)
    // A user can cancel beforeunload to finish editing. In that case the
    // browser never fires pageshow to replace a prematurely released lease.
    window.addEventListener('pagehide', leave)
    window.addEventListener('pageshow', restore)
    void refresh()
    return () => {
      session.current = null
      window.clearInterval(heartbeat)
      window.removeEventListener('pagehide', leave)
      window.removeEventListener('pageshow', restore)
      leave()
    }
  }, [enabled, gallery, applyPresenceCounts, clearPresenceScope])

  useEffect(() => session.current?.move(), [currentGalleryId])

  const disconnected = useRef(false)
  useEffect(() => {
    if (connectionStatus === 'live' && disconnected.current) {
      disconnected.current = false
      session.current?.refresh()
    } else if (connectionStatus === 'reconnecting' || connectionStatus === 'offline') {
      disconnected.current = true
      session.current?.disconnect()
    }
  }, [connectionStatus])
}
