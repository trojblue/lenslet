import { vi } from 'vitest'
import { deferred } from '../../lib/__tests__/fixtures'
import { FetchError } from '../../lib/fetcher'
import type { AcceptedEventIdentity, LabelPersistenceState, Sidecar, SidecarMutationResponse } from '../../lib/types'
import { api } from '../client'

export function identity(bootEpoch: string, eventId: number): AcceptedEventIdentity {
  return { boot_epoch: bootEpoch, event_id: eventId }
}

export function persistenceStatus(
  bootEpoch: string,
  eventId: number,
  state: LabelPersistenceState['state'] = 'saved',
): LabelPersistenceState {
  return {
    enabled: true,
    boot_epoch: bootEpoch,
    state,
    durable_watermark: identity(bootEpoch, eventId),
    pending_count: state === 'pending' ? 1 : 0,
    pending_bytes: state === 'pending' ? 128 : 0,
    max_pending_count: 10_000,
    max_pending_bytes: 16 * 1024 * 1024,
    error: state === 'failed' ? 'disk full' : null,
    failure_total: state === 'failed' ? 1 : 0,
    deadline_breach_total: 0,
  }
}

export function mockDelayedPatch() {
  const reply = deferred<SidecarMutationResponse>()
  const save = vi.spyOn(api, 'patchSidecar').mockReturnValueOnce(reply.promise)
  return { save, reply }
}

export function mockPatchConflict(current: Sidecar) {
  return vi.spyOn(api, 'patchSidecar').mockRejectedValueOnce(new FetchError(409, 'Conflict', '/item', { current }))
}
