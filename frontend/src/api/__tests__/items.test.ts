import { afterEach, describe, expect, it, vi } from 'vitest'
import { LONG_SYNC_THRESHOLD_MS } from '../../lib/constants'
import { FetchError } from '../../lib/fetcher'
import type { Sidecar, SidecarMutationResponse } from '../../lib/types'
import { api } from '../client'
import { labelPersistenceTracker, subscribeLabelPersistenceRefresh } from '../labelPersistence'
import {
  applyTagChanges,
  bulkUpdateSidecars,
  discardSidecarEdit,
  isLocalSidecarMutation,
  observeSidecarUpdate,
  pendingSidecarEdit,
  pendingSidecarStatus,
  queueSidecarUpdate,
  retrySidecarEdit,
  splitSidecarConflict,
  subscribeAnnotationSnapshots,
  subscribeLongRunningSidecarSave,
  syncStatusSnapshot,
} from '../items'

const path = '/photos/lake.jpg'
const current: Sidecar = {
  v: 1, version: 3, notes: 'Water', tags: ['lake'], updated_by: 'web', updated_at: '',
}

function saved(version: number): SidecarMutationResponse {
  return {
    sidecar: { ...current, version },
    mutation_id: 'local',
    persistence: 'saved',
    durable_watermark: { boot_epoch: 'test', event_id: version },
  }
}

afterEach(() => {
  discardSidecarEdit(path)
  vi.restoreAllMocks()
})

describe('annotation writes', () => {
  it('publishes a verified local rating immediately and only once when the live event beats PATCH', async () => {
    let reply!: (value: SidecarMutationResponse) => void
    const body = new Promise<SidecarMutationResponse>(resolve => { reply = resolve })
    const patch = vi.spyOn(api, 'patchSidecar').mockReturnValue(body)
    const publish = vi.fn()
    const unsubscribe = subscribeAnnotationSnapshots(publish)
    try {
      const save = queueSidecarUpdate(path, { star: 1 }, current)
      await vi.waitFor(() => expect(patch).toHaveBeenCalledOnce())
      const mutationId = patch.mock.calls[0][2]!.idempotencyKey!
      const sidecar = { ...current, version: 4, star: 1 as const }
      const receipt = saved(4)
      const response = { ...receipt, sidecar, mutation_id: mutationId, accepted_event: receipt.durable_watermark }
      observeSidecarUpdate(path, sidecar, response)
      expect(publish).toHaveBeenCalledWith({ path, sidecar, mutationId, acceptedEvent: response.accepted_event, changedFields: ['star'] })
      observeSidecarUpdate(path, sidecar, response)
      reply(response)
      expect(await save).toBe(true)
      expect(publish).toHaveBeenCalledOnce()
    } finally {
      unsubscribe()
    }
  })

  it.each([true, false])('loses the PATCH response body with live acknowledgement %s', async acknowledged => {
    vi.useFakeTimers()
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const response = new Response()
      vi.spyOn(response, 'text').mockRejectedValue(new TypeError('Connection lost'))
      return response
    })
    try {
      const save = queueSidecarUpdate(path, { notes: 'Mine' }, current)
      await vi.advanceTimersByTimeAsync(0)
      const keys = () => send.mock.calls.map(([, request]) => new Headers(request?.headers).get('Idempotency-Key'))
      const key = keys()[0]!
      expect(isLocalSidecarMutation(key)).toBe(true)
      if (acknowledged) {
        const receipt = saved(4)
        observeSidecarUpdate(path, { ...current, notes: 'Mine', version: 4 }, {
          ...receipt, mutation_id: key, accepted_event: receipt.durable_watermark,
        })
      }
      await vi.advanceTimersByTimeAsync(acknowledged ? 0 : 3100)
      expect(vi.getTimerCount()).toBe(0)
      expect(await save).toBe(acknowledged)
      expect(keys()).toEqual(acknowledged ? [key] : [key, key, key])
      if (acknowledged) expect(pendingSidecarEdit(path)).toBeNull()
      else expect(pendingSidecarEdit(path)).toMatchObject({ failed: true, fields: { notes: 'Mine' } })
    } finally {
      vi.useRealTimers()
    }
  })

  it('bounds stalled PATCH bodies without inventing a receipt or dropping the pending edit', async () => {
    vi.useFakeTimers()
    const finish: Array<() => void> = []
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const response = new Response()
      vi.spyOn(response, 'text').mockImplementation(() => new Promise(resolve => {
        finish.push(() => resolve(JSON.stringify(saved(4))))
      }))
      return response
    })
    try {
      const pending = queueSidecarUpdate(path, { notes: 'Pending' }, current)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(send).toHaveBeenCalledTimes(3)
      const requests = send.mock.calls.map(([, request]) => request!)
      expect(new Set(requests.map(r => new Headers(r.headers).get('Idempotency-Key'))).size).toBe(1)
      expect(requests.every(r => r.signal?.aborted)).toBe(true)
      expect(await pending).toBe(false)
      for (const release of finish) release()
      await vi.advanceTimersByTimeAsync(0)
      expect(pendingSidecarEdit(path)).toMatchObject({ failed: true, fields: { notes: 'Pending' } })
      expect(syncStatusSnapshot()).toMatchObject({ state: 'error', reviewPath: path })
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('signals only when a save exceeds the threshold or the last overdue save ends', async () => {
    vi.useFakeTimers()
    const finish: Array<() => void> = []
    const changes: boolean[] = []
    const unsubscribe = subscribeLongRunningSidecarSave((active) => changes.push(active))
    vi.spyOn(api, 'patchSidecar').mockImplementation(() => new Promise((resolve) => {
      finish.push(() => resolve(saved(4)))
    }))
    const start = (name: string) => queueSidecarUpdate(name, { notes: 'New' }, current)
    try {
      const fast = start('/fast.jpg')
      await vi.advanceTimersByTimeAsync(100)
      const first = start('/first.jpg')
      const second = start('/second.jpg')
      finish[0]()
      await fast
      await vi.advanceTimersByTimeAsync(LONG_SYNC_THRESHOLD_MS)
      expect(changes).toEqual([])
      await vi.advanceTimersByTimeAsync(1)
      expect(changes).toEqual([true])
      finish[1]()
      await first
      expect(changes).toEqual([true])
      finish[2]()
      await second
      expect(changes).toEqual([true, false])

      const pending = start('/pending.jpg')
      await Promise.resolve()
      unsubscribe()
      expect(vi.getTimerCount()).toBe(1) // Only the PATCH deadline remains.
      finish[3]()
      await pending
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      unsubscribe()
      for (const done of finish) done()
      vi.useRealTimers()
    }
  })

  it('keeps the first unsaved image reachable as other writes fail, resolve and retry', async () => {
    const other = '/portraits/lake.jpg'
    const save = vi.spyOn(api, 'patchSidecar').mockRejectedValue(new FetchError(403, 'Forbidden', '/item'))
    try {
      await queueSidecarUpdate(path, { tags: ['blue'] }, current)
      const first = syncStatusSnapshot()
      expect(first).toMatchObject({ state: 'error', reviewPath: path })
      await queueSidecarUpdate(other, { notes: 'Rain' }, current)
      expect(syncStatusSnapshot()).toBe(first)
      const second = syncStatusSnapshot(first.reviewRevision)
      expect(second).toMatchObject({ state: 'error', reviewPath: other })
      expect(syncStatusSnapshot(second.reviewRevision)).toBe(first)
      discardSidecarEdit(path)
      expect(syncStatusSnapshot()).toBe(second)
      await retrySidecarEdit(other)
      expect(syncStatusSnapshot()).not.toBe(second)
      expect(syncStatusSnapshot().reviewPath).toBe(other)
      expect(save).toHaveBeenCalledTimes(3)
      discardSidecarEdit(other)
      expect(syncStatusSnapshot().reviewPath).toBeUndefined()
    } finally {
      discardSidecarEdit(other)
    }
  })

  it('reports only edits in the export scope, with blocked edits taking priority', async () => {
    vi.spyOn(api, 'patchSidecar')
      .mockRejectedValueOnce(new FetchError(400, 'Invalid', '/item'))
      .mockResolvedValueOnce(saved(4))
    await queueSidecarUpdate(path, { notes: 'Rain' }, current)
    const saving = queueSidecarUpdate('/photos/tree.jpg', { notes: 'Oak' }, current)
    expect(pendingSidecarStatus((p) => p.startsWith('/photos/'))).toBe('blocked')
    expect(pendingSidecarStatus((p) => p === '/photos/tree.jpg')).toBe('saving')
    expect(pendingSidecarStatus((p) => p.startsWith('/trips/'))).toBeNull()
    discardSidecarEdit(path)
    await saving
    expect(pendingSidecarStatus(() => true)).toBeNull()
  })

  it('reserves the whole batch before yielding but bounds network concurrency', async () => {
    const paths = Array.from({ length: 7 }, (_, index) => `/photos/${index}.jpg`)
    let release!: () => void
    const pause = new Promise<void>((resolve) => { release = resolve })
    const reads = vi.spyOn(api, 'getSidecar').mockResolvedValue(current)
    const save = vi.spyOn(api, 'patchSidecar').mockImplementation(async () => {
      await pause
      return saved(4)
    })
    const batch = bulkUpdateSidecars(paths, { star: 4 }, paths.map((path) => ({ path, star: null })))
    try {
      await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(6))
      expect(reads).toHaveBeenCalledTimes(6)
      expect(pendingSidecarEdit(paths[6])?.fields.star).toBe(4)
      void queueSidecarUpdate(paths[6], { star: 2 }, current)
    } finally {
      release()
      await batch
    }
    expect(save).toHaveBeenCalledTimes(7)
    expect(save.mock.calls[6].slice(0, 2)).toEqual([paths[6], { base_version: 3, set_star: 2 }])
  })

  it('checks durability once after a batch of unchanged ratings, even if the last write fails', async () => {
    const paths = Array.from({ length: 24 }, (_, index) => `/photos/${index}.jpg`)
    const refresh = vi.fn()
    const unsubscribe = subscribeLabelPersistenceRefresh(refresh)
    const publish = vi.fn()
    const stop = subscribeAnnotationSnapshots(publish)
    const denied = paths[paths.length - 1]
    const save = vi.spyOn(api, 'patchSidecar').mockImplementation(async (path) => {
      if (path === denied) throw new FetchError(403, 'Forbidden', '/item')
      return { ...saved(current.version), persistence: 'pending' }
    })
    try {
      await bulkUpdateSidecars(paths, { star: null }, paths.map((path) => ({ ...current, path })))
      expect(save).toHaveBeenCalledTimes(paths.length)
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(publish).not.toHaveBeenCalled()
      expect(syncStatusSnapshot().reviewPath).toBe(denied)
      discardSidecarEdit(denied)
      expect(syncStatusSnapshot().state).toBe('saving')
    } finally {
      unsubscribe()
      stop()
      discardSidecarEdit(denied)
      labelPersistenceTracker.reset()
    }
  })

  it('projects a new revision once without reporting an unchanged rating as an edit', async () => {
    const share = vi.fn()
    const unsubscribe = subscribeAnnotationSnapshots(share)
    vi.spyOn(api, 'getSidecar').mockResolvedValue(current)
    vi.spyOn(api, 'patchSidecar').mockResolvedValue(saved(current.version))
    try {
      const before = { ...current, version: undefined, notes: 'Old' }
      await queueSidecarUpdate(path, { star: null }, before)
      expect(share).toHaveBeenCalledExactlyOnceWith({ path, sidecar: current, changedFields: ['notes'] })
      share.mockClear()
      await queueSidecarUpdate(path, { star: null })
      expect(share).toHaveBeenCalledExactlyOnceWith({ path, sidecar: current, changedFields: [] })
    } finally {
      unsubscribe()
    }
  })

  it('does not overwrite a peer edit made while typing a group note', async () => {
    vi.spyOn(api, 'getSidecar').mockResolvedValue(current)
    const save = vi.spyOn(api, 'patchSidecar').mockResolvedValue(saved(4))
    const other = '/photos/tree.jpg'
    const batch = bulkUpdateSidecars([path, other], { notes: 'Group note' }, [
      { path, notes: 'Before their change' },
      { path: other, notes: 'Water' },
    ])
    await batch
    expect(syncStatusSnapshot().reviewPath).toBe(path)
    expect(pendingSidecarEdit(other)).toBeNull()
    expect(save).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0][0]).toBe(other)
    expect(pendingSidecarEdit(path)?.conflict).toEqual(current)
    await expect(retrySidecarEdit(path)).resolves.toBe(true)
    expect(save.mock.calls[1].slice(0, 2)).toEqual([path, { base_version: 3, set_notes: 'Group note' }])
  })

  it('does not report a resolved conflict again after slower photos finish saving', async () => {
    let finish!: (response: SidecarMutationResponse) => void
    const slow = new Promise<SidecarMutationResponse>((resolve) => { finish = resolve })
    vi.spyOn(api, 'getSidecar').mockResolvedValue(current)
    vi.spyOn(api, 'patchSidecar').mockReturnValue(slow)
    const other = '/photos/tree.jpg'
    const batch = bulkUpdateSidecars([path, other], { notes: 'Group' }, [
      { path, notes: 'Before' },
      { path: other, notes: 'Water' },
    ])
    await vi.waitFor(() => expect(pendingSidecarEdit(path)?.conflict).toEqual(current))
    discardSidecarEdit(path)
    finish(saved(4))
    await batch
    expect(syncStatusSnapshot().reviewPath).toBeUndefined()
  })

  it('merges successive shared-tag edits without replacing a photo’s other tags', async () => {
    const save = vi.spyOn(api, 'patchSidecar').mockResolvedValue(saved(4))
    const first = queueSidecarUpdate(path, { tags: { add: ['fog'], remove: ['sunny'] } }, current)
    const second = queueSidecarUpdate(path, { tags: { add: ['mist'], remove: ['fog'] } })
    expect(applyTagChanges(['sunny', 'lake'], pendingSidecarEdit(path)?.fields.tags)).toEqual(['lake', 'mist'])
    await Promise.all([first, second])
    expect(save).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0][1]).toEqual({ base_version: 3, add_tags: ['mist'], remove_tags: ['sunny', 'fog'] })
  })

  it('keeps independent group tags when a peer removed one of the tags being added', async () => {
    vi.spyOn(api, 'getSidecar').mockResolvedValue(current)
    const save = vi.spyOn(api, 'patchSidecar').mockResolvedValue(saved(4))
    const tags = { add: ['lake', 'mist', 'shore'], remove: [] }
    const result = queueSidecarUpdate(path, { tags }, { tags: ['mist'] })
    await expect(result).resolves.toBe(false)
    expect(save).not.toHaveBeenCalled()
    expect(splitSidecarConflict(pendingSidecarEdit(path)!)).toEqual({
      review: { tags: { add: ['mist'], remove: [] } },
      keep: { tags: { add: ['shore'], remove: [] } },
    })
    discardSidecarEdit(path)
    await vi.waitFor(() => expect(pendingSidecarEdit(path)).toBeNull())
    expect(save.mock.calls[0][1]).toEqual({ base_version: 3, add_tags: ['shore'] })
  })

  it('keeps an independent tags edit when accepting the other writer’s notes', async () => {
    const save = vi.spyOn(api, 'patchSidecar')
      .mockRejectedValueOnce(new FetchError(409, 'Conflict', '/item', { current }))
      .mockResolvedValueOnce(saved(4))
    await queueSidecarUpdate(path, { notes: 'Mine' }, { ...current, notes: 'Original', version: 2 })
    await queueSidecarUpdate(path, { tags: ['clouds'] }, current)
    discardSidecarEdit(path)
    await vi.waitFor(() => expect(pendingSidecarEdit(path)).toBeNull())
    expect(save.mock.calls[1][1]).toEqual({ base_version: 3, set_tags: ['clouds'] })
  })

  it.each(['GET', 'PATCH'])('shares a peer edit learned only from a %s conflict', async (method) => {
    const original = { ...current, notes: 'Original', version: method === 'GET' ? undefined : 2 }
    vi.spyOn(api, 'getSidecar').mockResolvedValue(current)
    vi.spyOn(api, 'patchSidecar').mockRejectedValue(new FetchError(409, 'Conflict', '/item', { current }))
    const share = vi.fn()
    const unsubscribe = subscribeAnnotationSnapshots(share)
    try {
      await expect(queueSidecarUpdate(path, { notes: 'Mine' }, original)).resolves.toBe(false)
      discardSidecarEdit(path)
      expect(share).toHaveBeenCalledExactlyOnceWith({ path, sidecar: current, changedFields: ['notes'] })
    } finally {
      unsubscribe()
    }
  })

  it('retains peer changes read before a failed independent edit is discarded', async () => {
    const peer = { ...current, tags: ['shore'], star: 4 as const }
    vi.spyOn(api, 'getSidecar').mockResolvedValue(peer)
    vi.spyOn(api, 'patchSidecar').mockRejectedValue(new FetchError(400, 'Invalid', '/item'))
    const share = vi.fn()
    const unsubscribe = subscribeAnnotationSnapshots(share)
    try {
      const before = { notes: current.notes, tags: current.tags, star: null }
      await expect(queueSidecarUpdate(path, { notes: 'Mine' }, before)).resolves.toBe(false)
      discardSidecarEdit(path)
      expect(share).toHaveBeenCalledExactlyOnceWith({ path, sidecar: peer, changedFields: ['tags', 'star'] })
    } finally {
      unsubscribe()
    }
  })

  it.each(['GET', 'PATCH'])('reviews the latest live change after a delayed %s conflict', async (method) => {
    const original = { ...current, notes: 'Original', version: method === 'GET' ? undefined : 2 }
    const newer = { ...current, version: 4, notes: 'Updated again' }
    vi.spyOn(api, 'getSidecar').mockResolvedValue(current)
    vi.spyOn(api, 'patchSidecar').mockRejectedValue(new FetchError(409, 'Conflict', '/item', { current }))
    const saving = queueSidecarUpdate(path, { notes: 'Mine' }, original)
    await Promise.resolve()
    observeSidecarUpdate(path, newer)
    await expect(saving).resolves.toBe(false)
    expect(pendingSidecarEdit(path)?.conflict).toEqual(newer)
  })

  it('skips a duplicate write when the live update already meets the request', async () => {
    const save = vi.spyOn(api, 'patchSidecar')
      .mockRejectedValueOnce(new FetchError(409, 'Conflict', '/item', { current }))
    const saving = queueSidecarUpdate(path, { notes: 'Water' }, { ...current, notes: 'Dry', version: 2 })
    await Promise.resolve()
    observeSidecarUpdate(path, current)
    await expect(saving).resolves.toBe(true)
    expect(save).toHaveBeenCalledTimes(1)
    expect(pendingSidecarEdit(path)).toBeNull()
  })

  it('saves just the independent tags when a peer resolves the competing note', async () => {
    const save = vi.spyOn(api, 'patchSidecar')
      .mockRejectedValueOnce(new FetchError(409, 'Conflict', '/item', { current }))
      .mockResolvedValueOnce(saved(5))
    await queueSidecarUpdate(path, { notes: 'Mine' }, { ...current, version: 2, notes: 'Before' })
    await queueSidecarUpdate(path, { tags: ['shore'] }, current)
    observeSidecarUpdate(path, { ...current, notes: 'Mine', version: 4 })
    await vi.waitFor(() => expect(pendingSidecarEdit(path)).toBeNull())
    expect(save.mock.calls[1][1]).toEqual({ base_version: 4, set_tags: ['shore'] })
  })

  it.each([null, 5] as const)('keeps a reverted note under review when the peer rating is %s', async star => {
    const save = vi.spyOn(api, 'patchSidecar')
      .mockRejectedValueOnce(new FetchError(409, 'Conflict', '/item', { current }))
      .mockResolvedValueOnce(saved(6))
    await queueSidecarUpdate(path, { notes: 'Mine', star: 3 }, { ...current, notes: '', version: 2 })
    const reverted = { ...current, notes: '', star, version: 4 }
    observeSidecarUpdate(path, reverted)
    observeSidecarUpdate(path, { ...reverted, tags: ['peer'], version: 5 })
    expect(splitSidecarConflict(pendingSidecarEdit(path)!)).toEqual(star
      ? { review: { notes: 'Mine', star: 3 }, keep: {} }
      : { review: { notes: 'Mine' }, keep: { star: 3 } })
    expect(save).toHaveBeenCalledTimes(1)
    discardSidecarEdit(path)
    await vi.waitFor(() => expect(pendingSidecarEdit(path)).toBeNull())
    expect(save.mock.calls.slice(1).map(([, patch]) => patch)).toEqual(star ? [] : [{ base_version: 5, set_star: 3 }])
  })

  it('does not replay a note a peer withdrew during a rating conflict', async () => {
    const save = vi.spyOn(api, 'patchSidecar').mockRejectedValueOnce(new FetchError(409, 'Conflict', '/item', { current }))
    await queueSidecarUpdate(path, { notes: 'Mine', star: 3 }, { ...current, notes: '', version: 2 })
    observeSidecarUpdate(path, { ...current, notes: 'Mine', star: 4, version: 4 })
    expect(splitSidecarConflict(pendingSidecarEdit(path)!).review).toEqual({ star: 3 })
    observeSidecarUpdate(path, { ...current, notes: '', star: 4, version: 5 })
    expect(splitSidecarConflict(pendingSidecarEdit(path)!).review).toEqual({ notes: 'Mine', star: 3 })
    discardSidecarEdit(path)
    expect(pendingSidecarEdit(path)).toBeNull()
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('preserves the disputed rating and tags when both return to their original values', async () => {
    const peer = { ...current, star: 4, tags: ['rain'] }
    const save = vi.spyOn(api, 'patchSidecar')
      .mockRejectedValueOnce(new FetchError(409, 'Conflict', '/item', { current: peer }))
      .mockResolvedValueOnce(saved(5))
    await queueSidecarUpdate(path, { notes: 'Mine', star: 3, tags: ['sky'] }, { ...current, version: 2 })
    observeSidecarUpdate(path, { ...current, version: 4 })
    expect(splitSidecarConflict(pendingSidecarEdit(path)!)).toEqual({
      review: { star: 3, tags: ['sky'] }, keep: { notes: 'Mine' },
    })
    discardSidecarEdit(path)
    await vi.waitFor(() => expect(pendingSidecarEdit(path)).toBeNull())
    expect(save.mock.calls[1][1]).toEqual({ base_version: 4, set_notes: 'Mine' })
  })

  it('rebases a note after a peer changes only the tags during the save', async () => {
    const save = vi.spyOn(api, 'patchSidecar')
      .mockRejectedValueOnce(new FetchError(409, 'Conflict', '/item', { current }))
      .mockResolvedValueOnce(saved(4))
    const original = { ...current, tags: ['pond'], version: 2 }
    await expect(queueSidecarUpdate(path, { notes: 'Mine' }, original)).resolves.toBe(true)
    expect(save.mock.calls.map(([, patch]) => patch)).toEqual([
      { base_version: 2, set_notes: 'Mine' },
      { base_version: 3, set_notes: 'Mine' },
    ])
    expect(save.mock.calls[0][2]?.idempotencyKey).not.toBe(save.mock.calls[1][2]?.idempotencyKey)
    expect(pendingSidecarEdit(path)).toBeNull()
  })

  it.each([2, 3])('reviews competing values even when a restart returns revision %s', async version => {
    const peer = { ...current, version, notes: 'Replacement' }
    const save = vi.spyOn(api, 'patchSidecar')
      .mockRejectedValueOnce(new FetchError(409, 'Conflict', '/item', { current: peer }))
      .mockResolvedValueOnce(saved(version + 1))
    await expect(queueSidecarUpdate(path, { notes: 'Mine' }, current)).resolves.toBe(false)
    expect(pendingSidecarEdit(path)?.conflict).toEqual(peer)
    expect(save.mock.calls[0][2]?.before).toEqual({ notes: 'Water' })
    await expect(retrySidecarEdit(path)).resolves.toBe(true)
    expect(save.mock.calls[1][1]).toEqual({ base_version: version, set_notes: 'Mine' })
    expect(save.mock.calls[1][2]?.before).toEqual({ notes: 'Replacement' })
  })

  it('rechecks an unrelated change against a restored lower revision', async () => {
    const peer = { ...current, version: 1, star: 4 as const }
    const save = vi.spyOn(api, 'patchSidecar')
      .mockRejectedValueOnce(new FetchError(409, 'Conflict', '/item', { current: peer }))
      .mockResolvedValueOnce(saved(2))
    await expect(queueSidecarUpdate(path, { tags: { add: ['sky'], remove: [] } }, current)).resolves.toBe(true)
    expect(save.mock.calls[1][1]).toEqual({ base_version: 1, add_tags: ['sky'] })
    expect(save.mock.calls[1][2]?.before).toEqual({ tags: [] })
  })

  it('saves the latest draft across two unrelated edits using the newest live version', async () => {
    const next = { ...current, star: 3 as const, version: 4 }
    const live = { ...next, tags: ['lake', 'shore'], version: 5 }
    const save = vi.spyOn(api, 'patchSidecar')
      .mockRejectedValueOnce(new FetchError(409, 'Conflict', '/item', { current }))
      .mockImplementationOnce(async () => {
        void queueSidecarUpdate(path, { notes: 'Revised' })
        observeSidecarUpdate(path, live)
        throw new FetchError(409, 'Conflict', '/item', { current: next })
      })
      .mockResolvedValueOnce({ ...saved(6), sidecar: { ...live, version: 6, notes: 'Revised' } })
    const original = { ...current, tags: ['pond'], version: 2 }
    await expect(queueSidecarUpdate(path, { notes: 'Mine' }, original)).resolves.toBe(true)
    expect(save.mock.calls.map(([, patch]) => patch)).toEqual([
      { base_version: 2, set_notes: 'Mine' },
      { base_version: 3, set_notes: 'Mine' },
      { base_version: 5, set_notes: 'Revised' },
    ])
    expect(pendingSidecarEdit(path)).toBeNull()
  })

  it('offers retry for continuing unrelated edits without blocking the rest of a batch', async () => {
    const other = '/photos/tree.jpg'
    const tags = { add: ['clouds'], remove: [] }
    const latest = { ...current, version: 6, tags: ['lake', 'shore'] }
    const save = vi.spyOn(api, 'patchSidecar').mockImplementation(async (target, patch) => {
      if (target === other) return saved(4)
      const version = patch.base_version! + 1
      if (version <= 6) throw new FetchError(409, 'Conflict', '/item', {
        current: version === 6 ? latest : { ...current, version, notes: String(version) },
      })
      return { ...saved(7), sidecar: { ...latest, version: 7, tags: [...latest.tags, 'clouds'] } }
    })
    await bulkUpdateSidecars([path, other], { tags }, [path, other].map((path) => ({ ...current, path })))
    expect(save).toHaveBeenCalledTimes(4)
    expect(pendingSidecarEdit(other)).toBeNull()
    expect(pendingSidecarEdit(path)).toEqual({ fields: { tags }, baseline: latest, failed: true })
    expect(syncStatusSnapshot()).toMatchObject({ message: 'Unsaved changes', reviewPath: path })
    await expect(retrySidecarEdit(path)).resolves.toBe(true)
    expect(save.mock.calls[4].slice(0, 2)).toEqual([path, { base_version: 6, add_tags: ['clouds'] }])
    expect(pendingSidecarEdit(path)).toBeNull()
  })

  it('still reviews a competing rating on the last automatic attempt', async () => {
    const peer = { ...current, star: 5 as const, version: 6 }
    const save = vi.spyOn(api, 'patchSidecar').mockImplementation(async (_, patch) => {
      const version = patch.base_version! + 1
      throw new FetchError(409, 'Conflict', '/item', {
        current: version === 6 ? peer : { ...current, version, notes: String(version) },
      })
    })
    await expect(queueSidecarUpdate(path, { star: 2 }, current)).resolves.toBe(false)
    expect(save).toHaveBeenCalledTimes(3)
    expect(pendingSidecarEdit(path)?.conflict).toEqual(peer)
    expect(syncStatusSnapshot()).toMatchObject({ message: 'Conflicting edits', reviewPath: path })
  })

  it('protects a tag changed while the author typed during a separate note rebase', async () => {
    const original = { ...current, version: 2, tags: [] }
    const accepted = { ...current, version: 4, notes: 'Mine' }
    const save = vi.spyOn(api, 'patchSidecar')
      .mockRejectedValueOnce(new FetchError(409, 'Conflict', '/item', { current }))
      .mockImplementationOnce(async () => {
        void queueSidecarUpdate(path, { tags: ['mist'] }, original)
        return { ...saved(4), sidecar: accepted }
      })
      .mockResolvedValue(saved(5))
    await expect(queueSidecarUpdate(path, { notes: 'Mine' }, original)).resolves.toBe(false)
    expect(save).toHaveBeenCalledTimes(2)
    expect(pendingSidecarEdit(path)).toMatchObject({ fields: { tags: ['mist'] }, conflict: accepted })
    expect(splitSidecarConflict(pendingSidecarEdit(path)!)).toEqual({ review: { tags: ['mist'] }, keep: {} })
  })

  it('keeps the peer tag the author saw before a delayed note acknowledgement', async () => {
    const accepted = { ...current, version: 4, notes: 'Mine' }
    const peer = { ...accepted, version: 5, tags: ['lake', 'forest'] }
    const tags = [...peer.tags, 'mist']
    const save = vi.spyOn(api, 'patchSidecar')
      .mockImplementationOnce(async () => {
        observeSidecarUpdate(path, peer)
        void queueSidecarUpdate(path, { tags }, peer)
        return { ...saved(4), sidecar: accepted }
      })
      .mockResolvedValueOnce({ ...saved(6), sidecar: { ...peer, tags, version: 6 } })
    await expect(queueSidecarUpdate(path, { notes: 'Mine' }, current)).resolves.toBe(true)
    expect(save.mock.calls.map(([, patch]) => patch)).toEqual([
      { base_version: 3, set_notes: 'Mine' },
      { base_version: 5, set_tags: tags },
    ])
  })

  it('checks mixed revisions before sending coalesced changes', async () => {
    const older = { ...current, version: 2, notes: 'Before' }
    vi.spyOn(api, 'getSidecar').mockResolvedValue(current)
    const save = vi.spyOn(api, 'patchSidecar').mockResolvedValue(saved(4))
    const rating = queueSidecarUpdate(path, { star: 5 }, current)
    const note = queueSidecarUpdate(path, { notes: 'Mine' }, older)
    await expect(Promise.all([rating, note])).resolves.toEqual([false, false])
    expect(save).not.toHaveBeenCalled()
    expect(splitSidecarConflict(pendingSidecarEdit(path)!)).toEqual({
      review: { notes: 'Mine' }, keep: { star: 5 },
    })
    discardSidecarEdit(path)
    await vi.waitFor(() => expect(pendingSidecarEdit(path)).toBeNull())
    expect(save.mock.calls[0][1]).toEqual({ base_version: 3, set_star: 5 })
  })

  it('sends subsequent changes after the first acknowledgement, including explicit clears', async () => {
    let acknowledge!: (response: SidecarMutationResponse) => void
    const first = new Promise<SidecarMutationResponse>((resolve) => { acknowledge = resolve })
    const save = vi.spyOn(api, 'patchSidecar')
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce(saved(5))
    const events: string[][] = []
    const unsubscribe = subscribeAnnotationSnapshots(({ changedFields }) => events.push(changedFields))
    try {
      const notes = queueSidecarUpdate(path, { notes: 'Cloud forest' }, current)
      await Promise.resolve()
      const key = save.mock.calls[0][2]?.idempotencyKey
      expect(isLocalSidecarMutation(key)).toBe(true)
      const tags = queueSidecarUpdate(path, { tags: [] }, current)
      const rating = queueSidecarUpdate(path, { star: 3 })
      const reset = queueSidecarUpdate(path, { star: null })
      expect(save).toHaveBeenCalledTimes(1)
      expect(pendingSidecarEdit(path)?.fields).toEqual({ notes: 'Cloud forest', tags: [], star: null })
      acknowledge(saved(4))
      await expect(Promise.all([notes, tags, rating, reset])).resolves.toEqual([true, true, true, true])
      expect(save.mock.calls.map(([, patch]) => patch)).toEqual([
        { base_version: 3, set_notes: 'Cloud forest' },
        { base_version: 4, set_tags: [], set_star: null },
      ])
      expect(events).toEqual([['notes'], ['star', 'tags']])
      expect(pendingSidecarEdit(path)).toBeNull()
      expect(isLocalSidecarMutation(key)).toBe(false)
    } finally {
      unsubscribe()
    }
  })

  it('ignores late acknowledgements superseded during this write only', async () => {
    let acknowledge!: (response: SidecarMutationResponse) => void
    const first = new Promise<SidecarMutationResponse>((resolve) => { acknowledge = resolve })
    vi.spyOn(api, 'patchSidecar')
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce(saved(2))
    const events: number[] = []
    const unsubscribe = subscribeAnnotationSnapshots(({ sidecar }) => events.push(sidecar.version))
    try {
      const pending = queueSidecarUpdate(path, { notes: 'Mine' }, current)
      await Promise.resolve()
      observeSidecarUpdate(path, { ...current, version: 5, notes: 'Written later' })
      acknowledge(saved(4))
      await expect(pending).resolves.toBe(true)
      expect(events).toEqual([])
      // A refreshed source can reuse a path at a lower version.
      const fresh = queueSidecarUpdate(path, { notes: 'Fresh' }, { ...current, version: 1 })
      await Promise.resolve()
      observeSidecarUpdate('/different.jpg', { ...current, version: 9 })
      await expect(fresh).resolves.toBe(true)
      expect(events).toEqual([2])
    } finally {
      unsubscribe()
    }
  })

  it('retains all fields after a real conflict and waits for explicit resolution', async () => {
    const save = vi.spyOn(api, 'patchSidecar')
      .mockRejectedValueOnce(new FetchError(409, 'Conflict', '/item', { current }))
      .mockResolvedValueOnce(saved(4))
    const original = { ...current, version: 2, tags: ['water'] }
    await queueSidecarUpdate(path, { tags: ['mist', 'fog'] }, original)
    await queueSidecarUpdate(path, { notes: 'Clouds' }, original)
    expect(save).toHaveBeenCalledTimes(1)
    expect(pendingSidecarEdit(path)?.conflict).toEqual(current)
    await expect(retrySidecarEdit(path)).resolves.toBe(true)
    expect(save.mock.calls[1][1]).toEqual({
      base_version: 3,
      set_tags: ['mist', 'fog'],
      set_notes: 'Clouds',
    })
    expect(pendingSidecarEdit(path)).toBeNull()
  })
})
