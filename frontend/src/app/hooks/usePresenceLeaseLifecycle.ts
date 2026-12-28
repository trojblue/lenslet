import { useEffect, useRef, useState } from 'react'
import { api, dispatchPresenceLeave, subscribeEvents, type ConnectionStatus } from '../../api/client'
import type { PresenceEvent } from '../../lib/types'
import { FetchError } from '../../lib/fetcher'
import { PRESENCE_HEARTBEAT_MS, PRESENCE_MOVE_COALESCE_MS } from '../../lib/constants'
import { useLatestRef } from '../../shared/hooks/useLatestRef'

type Lease = { galleryId: string; id: string; pendingGalleryId?: string }
type LeaseRequest = { galleryId: string; latest?: PresenceEvent; interrupted: boolean }

type UsePresenceLeaseLifecycleParams = {
  enabled: boolean
  presentedGalleryId: string
  connectionStatus: ConnectionStatus
}

function validCount(count: PresenceEvent): boolean {
  return !!count?.gallery_id && Number.isSafeInteger(count.viewing) && count.viewing >= 0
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
    return { lease: { galleryId: joined.gallery_id, id: joined.lease_id }, count: joined }
  }
  if (!lease) return join()

  try {
    if (lease.galleryId === galleryId) return await join(lease.id)
    const result = await api.movePresence(lease.galleryId, galleryId, lease.id)
    return {
      lease: { galleryId: result.to_scope.gallery_id, id: result.lease_id },
      count: result.to_scope,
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
  enabled, presentedGalleryId, connectionStatus,
}: UsePresenceLeaseLifecycleParams): number | undefined {
  const gallery = useLatestRef(presentedGalleryId)
  const session = useRef<PresenceSession | null>(null)
  const disconnected = useRef(false)
  const [presence, setPresence] = useState<PresenceEvent>()

  // The lease belongs to the page. Folder changes move the current lease and
  // share a single in-flight request with reconnects and heartbeat renewals.
  useEffect(() => {
    if (!enabled) return
    let lease: Lease | null = null
    let timer: number | undefined
    let target = gallery.current
    let generation = 0
    let active = true
    let inFlight: LeaseRequest | null = null
    let queued = false

    const needsSync = () => lease?.galleryId !== target || !!lease.pendingGalleryId
    // Only a successful join or move confirms this page is counted. The
    // ordered stream can already be ahead of its delayed HTTP response.
    const unsubscribe = subscribeEvents(event => {
      if (!active || event.type !== 'presence') return
      const count = event.data
      if (!validCount(count)) return
      if (inFlight?.galleryId === count.gallery_id) inFlight.latest = count
      if (lease?.galleryId !== count.gallery_id || lease.pendingGalleryId) return
      setPresence(previous => previous?.gallery_id === count.gallery_id && previous.viewing !== count.viewing
        ? count : previous)
    })

    function disconnect() {
      if (inFlight) inFlight.interrupted = true
      setPresence(undefined)
    }

    async function refresh() {
      if (!active) return
      if (inFlight) {
        queued = true
        return
      }
      const started = generation
      const isCurrent = () => started === generation
      const previous = lease
      // Losing a reply can leave the lease at either endpoint. Resolve that
      // move before adding a third folder so pagehide can always name both.
      const retry = previous?.pendingGalleryId
      const destination = retry && previous.galleryId !== target ? retry : target
      if (previous && previous.galleryId !== destination) {
        previous.pendingGalleryId = destination
        setPresence(undefined)
      }
      // A move can also start during an interruption. Renew the lease, but
      // don't display this count when the connection comes back.
      const request: LeaseRequest = { galleryId: destination, interrupted: disconnected.current }
      inFlight = request
      try {
        const next = await syncLease(destination, previous, isCurrent)
        if (!isCurrent()) {
          // The page could not release an unknown ID at pagehide. Even if
          // already restored, it will join under a separate lease.
          if (previous?.id !== next.lease.id) {
            dispatchPresenceLeave(next.lease.galleryId, next.lease.id)
          }
          return
        }
        lease = next.lease
        if (retry && destination !== target) queued = true
        const count = request.latest ?? next.count
        if (!request.interrupted && validCount(count)) {
          setPresence(previous => previous?.gallery_id === count.gallery_id && previous.viewing === count.viewing
            ? previous : count)
        }
      } catch {
        // A reconnect or heartbeat will retry this best-effort update.
      } finally {
        inFlight = null
        if (queued) {
          queued = false
          if (request.interrupted || needsSync()) void refresh()
        }
      }
    }

    function move() {
      if (target === gallery.current) return
      target = gallery.current
      window.clearTimeout(timer)
      if (!active) return
      timer = window.setTimeout(() => {
        if (inFlight || needsSync()) void refresh()
      }, PRESENCE_MOVE_COALESCE_MS)
    }

    function leave() {
      active = false
      generation++
      queued = false
      disconnect()
      window.clearTimeout(timer)
      if (lease) {
        dispatchPresenceLeave(lease.galleryId, lease.id, lease.pendingGalleryId)
        lease = null
      }
    }

    function restore() {
      if (active) return
      active = true
      void refresh()
    }

    session.current = { move, refresh, disconnect }
    const heartbeat = window.setInterval(refresh, PRESENCE_HEARTBEAT_MS)
    // A user can cancel beforeunload to finish editing. In that case the
    // browser never fires pageshow to replace a prematurely released lease.
    window.addEventListener('pagehide', leave)
    window.addEventListener('pageshow', restore)
    void refresh()
    return () => {
      session.current = null
      unsubscribe()
      window.clearInterval(heartbeat)
      window.removeEventListener('pagehide', leave)
      window.removeEventListener('pageshow', restore)
      leave()
    }
  }, [enabled, gallery])

  useEffect(() => session.current?.move(), [presentedGalleryId])

  useEffect(() => {
    if (connectionStatus === 'live' && disconnected.current) {
      disconnected.current = false
      session.current?.refresh()
    } else if (connectionStatus === 'reconnecting' || connectionStatus === 'offline') {
      disconnected.current = true
      session.current?.disconnect()
    }
  }, [connectionStatus])

  if (!enabled || connectionStatus !== 'live' || presence?.gallery_id !== presentedGalleryId) return
  return presence.viewing > 0 ? presence.viewing : undefined
}
