import { QueryClient } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { deferred, MemoryStorage } from '../../lib/__tests__/fixtures'
import type {
  AcceptedEventIdentity,
  Sidecar,
  SidecarMutationResponse,
} from '../../lib/types'
import { FetchError } from '../../lib/fetcher'
import { bindWorkspace, setImageSource } from '../../lib/workspace'
import { api } from '../client'
import { identity, mockDelayedPatch, mockPatchConflict, persistenceStatus } from './sidecars'
import { takeSidecarRecovery, type AnnotationColumn } from '../sidecarRecovery'
import {
  type SidecarDraftBatch,
  bindSidecarRecovery,
  discardSidecarEdit,
  holdSidecarWrites,
  observeSidecarUpdate,
  pendingSidecarChanges,
  pendingSidecarEdit,
  queueSidecarUpdate,
  registerSidecarDraft,
  retrySidecarEdit,
  reviewInterruptedSaves,
  splitSidecarConflict,
  switchSidecarColumn,
  syncStatusSnapshot,
} from '../items'
import {
  LabelPersistenceTracker,
  labelPersistenceTracker,
  requestLabelPersistenceRefresh,
  subscribeLabelPersistenceRefresh,
} from '../labelPersistence'

function response(bootEpoch: string, eventId: number): SidecarMutationResponse {
  return {
    sidecar: {
      v: 1,
      tags: [],
      notes: '',
      version: 2,
      updated_at: '',
      updated_by: 'test',
    },
    mutation_id: `mutation-${eventId}`,
    accepted_event: identity(bootEpoch, eventId),
    persistence: 'pending',
    durable_watermark: identity(bootEpoch, eventId - 1),
  }
}

function noopResponse(
  bootEpoch: string,
  eventId: number,
  persistence: SidecarMutationResponse['persistence'] = 'pending',
): SidecarMutationResponse {
  return {
    ...response(bootEpoch, eventId),
    accepted_event: null,
    persistence,
    durable_watermark: identity(bootEpoch, eventId),
  }
}

describe('local annotation recovery after an interrupted server flush', () => {
  const path = '/lake.jpg'
  const initial: Sidecar = { ...response('first', 1).sidecar, version: 1, tags: ['private'] }
  let controller: AbortController
  const handoff = () => window.sessionStorage.getItem('lenslet.unsavedAnnotations')

  const original = { id: 'a', name: 'Original' }
  const alternate = { id: 'b', name: 'Output' }

  function openTab(column: AnnotationColumn = original) {
    controller = new AbortController()
    bindSidecarRecovery('photos', column, true, controller.signal)
  }

  beforeEach(() => {
    vi.stubGlobal('window', Object.assign(new EventTarget(), {
      document: Object.assign(new EventTarget(), { hidden: false }),
      sessionStorage: new MemoryStorage(),
    }))
    openTab()
  })

  afterEach(() => {
    vi.useRealTimers()
    controller.abort()
    discardSidecarEdit(path)
    labelPersistenceTracker.reset()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  function accepted(sidecar: Sidecar) {
    return { ...response('first', sidecar.version), sidecar, durable_watermark: identity('first', 0) }
  }

  function draft(fields: SidecarDraftBatch['fields'], baseline = initial) {
    return registerSidecarDraft(() => ({ paths: [path], fields, items: [{ ...baseline, path }] }))
  }

  function acceptSaves(...versions: Sidecar[]) {
    const save = vi.spyOn(api, 'patchSidecar')
    for (const sidecar of versions) save.mockResolvedValueOnce(accepted(sidecar))
    return save
  }

  function reload(column: AnnotationColumn = original) {
    window.dispatchEvent(new Event('pagehide'))
    controller.abort()
    labelPersistenceTracker.reset()
    openTab(column)
  }

  async function restart(current: Sidecar, restored: AcceptedEventIdentity[] = []) {
    vi.spyOn(api, 'getSidecar').mockResolvedValue(current)
    const repairs = labelPersistenceTracker.observeStatus({
      ...persistenceStatus('second', 0), restored_watermarks: restored,
    })
    await reviewInterruptedSaves(new QueryClient(), repairs, 'second')
    labelPersistenceTracker.acknowledgeRepairs(repairs)
    return pendingSidecarEdit(path)
  }

  it('shows the current competing note on the first read after reloading a conflict', async () => {
    const before = { ...initial, notes: 'Original' }
    const peer = { ...before, notes: 'Peer', version: 2 }
    const save = mockPatchConflict(peer)
      .mockResolvedValueOnce(accepted({ ...peer, notes: 'Mine', version: 3 }))
    await queueSidecarUpdate(path, { notes: 'Mine' }, before)
    expect(pendingSidecarEdit(path)?.conflict).toEqual(peer)
    reload()
    observeSidecarUpdate(path, peer)
    expect(pendingSidecarEdit(path)?.conflict).toEqual(peer)
    expect(pendingSidecarEdit(path)?.recovered).toBeFalsy()
    expect(syncStatusSnapshot().message).toBe('Conflicting edits')
    expect(save).toHaveBeenCalledTimes(1)
    expect(await retrySidecarEdit(path)).toBe(true)
    expect(save.mock.calls[1][1]).toEqual({ base_version: 2, set_notes: 'Mine' })
    expect(pendingSidecarEdit(path)).toBeNull()
  })

  it('checks a recovered draft against the newest revision in this server session', () => {
    const save = vi.spyOn(api, 'patchSidecar')
    draft({ notes: 'Mine' })
    reload()
    labelPersistenceTracker.observeStatus(persistenceStatus('first', 0))
    observeSidecarUpdate(path, { ...initial, version: 4, tags: ['peer'] })
    observeSidecarUpdate(path, { ...initial, version: 3, notes: 'Older' })
    expect(pendingSidecarEdit(path)).toMatchObject({ recovered: true, fields: { notes: 'Mine' } })
    expect(pendingSidecarEdit(path)?.conflict).toBeUndefined()
    const peer = { ...initial, version: 5, notes: 'Newer' }
    observeSidecarUpdate(path, peer)
    observeSidecarUpdate(path, { ...initial, version: 4, notes: 'Mine' })
    expect(pendingSidecarEdit(path)?.conflict).toEqual(peer)
    labelPersistenceTracker.observeStatus(persistenceStatus('second', 0))
    observeSidecarUpdate(path, { ...initial, version: 2, notes: 'Mine' })
    expect(pendingSidecarEdit(path)).toBeNull()
    expect(save).not.toHaveBeenCalled()
  })

  it.each(['mine', 'theirs', 'matched'])('requires a separate decision for independent recovered tags (%s)', async choice => {
    const peer = { ...initial, version: 2, notes: 'Peer' }
    const agreed = { ...peer, version: 3, notes: 'Mine' }
    const save = vi.spyOn(api, 'patchSidecar').mockResolvedValue(accepted(agreed))
    const fields = { notes: 'Mine', tags: ['lake'] }
    draft(fields)
    reload()
    observeSidecarUpdate(path, peer)
    expect(splitSidecarConflict(pendingSidecarEdit(path)!)).toEqual({
      review: { notes: 'Mine' }, keep: { tags: ['lake'] },
    })
    if (choice === 'mine') {
      await retrySidecarEdit(path)
      expect(save.mock.calls[0][1]).toEqual({ base_version: 2, set_notes: 'Mine' })
    } else if (choice === 'theirs') discardSidecarEdit(path)
    else observeSidecarUpdate(path, agreed)
    expect(pendingSidecarEdit(path)).toMatchObject({ recovered: true, fields: { tags: ['lake'] } })
    expect(pendingSidecarChanges()[0]?.tags).toEqual(['lake'])
    discardSidecarEdit(path)
    expect(pendingSidecarEdit(path)).toBeNull()
    expect(save).toHaveBeenCalledTimes(choice === 'mine' ? 1 : 0)
  })

  it('keeps a failed conflict retry separate from the recovered tags through another save attempt', async () => {
    const peer = { ...initial, version: 2, notes: 'Peer' }
    const save = vi.spyOn(api, 'patchSidecar')
      .mockRejectedValueOnce(new FetchError(403, 'Read only', '/item'))
      .mockResolvedValueOnce(accepted({ ...peer, notes: 'Mine', version: 3 }))
    const fields = { notes: 'Mine', tags: ['lake'] }
    draft(fields)
    reload()
    observeSidecarUpdate(path, peer)
    expect(await retrySidecarEdit(path)).toBe(false)
    expect(splitSidecarConflict(pendingSidecarEdit(path)!)).toEqual({
      review: { notes: 'Mine' }, keep: { tags: ['lake'] },
    })
    expect(await retrySidecarEdit(path)).toBe(true)
    expect(save.mock.calls.map(([, patch]) => patch)).toEqual([
      { base_version: 2, set_notes: 'Mine' }, { base_version: 2, set_notes: 'Mine' },
    ])
    expect(pendingSidecarEdit(path)).toMatchObject({ recovered: true, fields: { tags: ['lake'] } })
  })

  it('releases an occupied save slot only for the matching live receipt and keeps it until durable', async () => {
    vi.useFakeTimers()
    Object.assign(window, { location: new URL('http://gallery.test') })
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(() => {}))
    const paths = Array.from({ length: 7 }, (_, index) => index ? `/photo-${index}.jpg` : path)
    const writes = paths.map(name => queueSidecarUpdate(name, { notes: 'Batch' }, initial))
    const receipt = (index: number) => {
      const options = send.mock.calls[index][1]!
      const sidecar = { ...initial, notes: 'Batch', version: 2 }
      return {
        ...accepted(sidecar), accepted_event: identity('first', index + 1),
        mutation_id: new Headers(options.headers).get('Idempotency-Key')!,
      }
    }
    await vi.advanceTimersByTimeAsync(0)
    expect(send).toHaveBeenCalledTimes(6)
    const first = receipt(0)
    observeSidecarUpdate(paths[1], first.sidecar, first)
    observeSidecarUpdate(path, first.sidecar, { ...first, durable_watermark: identity('other', 0) })
    observeSidecarUpdate(path, { ...first.sidecar, notes: 'Peer' }, first)
    observeSidecarUpdate(path, first.sidecar)
    await vi.advanceTimersByTimeAsync(0)
    expect(send).toHaveBeenCalledTimes(6)
    expect(send.mock.calls[0][1]?.signal?.aborted).toBe(false)

    observeSidecarUpdate(path, first.sidecar, first)
    await vi.advanceTimersByTimeAsync(150)
    expect(send.mock.calls[0][1]?.signal?.aborted).toBe(true)
    expect(send).toHaveBeenCalledTimes(7)
    for (let i = 1; i < paths.length; i++) {
      const event = receipt(i)
      observeSidecarUpdate(paths[i], event.sidecar, event)
    }
    await vi.advanceTimersByTimeAsync(150)
    expect(await Promise.all(writes)).toEqual(paths.map(() => true))
    expect(syncStatusSnapshot().state).toBe('saving')
    labelPersistenceTracker.observeStatus(persistenceStatus('first', paths.length))
    expect(syncStatusSnapshot().state).toBe('idle')
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([true, false])('keeps only the edits untouched by a peer before restart (delayed ACK %s)', async delayed => {
    const first = { ...initial, version: 2, notes: 'Mine', star: 4 as const, tags: ['private', 'sky', 'red'] }
    const peer = { ...first, version: 3, notes: '', star: null, tags: ['private', 'sky'] }
    const { save, reply } = mockDelayedPatch()
    const request = queueSidecarUpdate(path, {
      notes: first.notes, star: first.star, tags: { add: ['sky', 'red'], remove: [] },
    }, initial)
    await Promise.resolve()
    expect(save).toHaveBeenCalledOnce()
    if (delayed) observeSidecarUpdate(path, peer, accepted(peer))
    reply.resolve(accepted(first))
    await request
    if (!delayed) observeSidecarUpdate(path, peer, accepted(peer))
    expect(labelPersistenceTracker.snapshot().state).toBe('saving')
    const fields = { tags: { add: ['sky'], remove: [] } }
    expect(pendingSidecarChanges()).toEqual([{ path, ...fields }])
    reload()
    expect((await restart(initial))?.fields).toEqual(fields)
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('respects an explicit Keep theirs decision even when the peer event was missed', async () => {
    const first = { ...initial, version: 2, notes: 'Mine', star: 3 as const }
    const peer = { ...first, notes: '', version: 3 }
    const save = acceptSaves(first)
    await queueSidecarUpdate(path, { notes: first.notes, star: first.star }, initial)
    vi.spyOn(api, 'getSidecar').mockResolvedValueOnce(peer)
    await queueSidecarUpdate(path, { notes: 'Second draft' }, { ...first, version: undefined })
    expect(pendingSidecarEdit(path)?.conflict).toEqual(peer)
    discardSidecarEdit(path)
    expect((await restart(initial))?.fields).toEqual({ star: 3 })
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('trusts only the recovered prefix in the matching boot and keeps a later draft', async () => {
    const first = { ...initial, version: 2, notes: 'Reversed elsewhere' }
    const second = { ...first, version: 3, star: 4 as const }
    const save = acceptSaves(first, second)
    await queueSidecarUpdate(path, { notes: first.notes }, initial)
    await queueSidecarUpdate(path, { star: second.star }, first)
    draft({ tags: ['new'] }, second)
    reload()
    const current = { ...initial, version: 4 }
    const pending = await restart(current, [identity('unrelated', 99), identity('first', 2)])
    expect(pending?.fields).toEqual({ tags: ['new'], star: 4 })
    expect(save).toHaveBeenCalledTimes(2)
  })

  async function consecutiveSaves() {
    const draft = { notes: 'Draft', star: 2 as const, tags: ['private', 'draft'] }
    const first = { ...initial, ...draft, version: 2 }
    const fields = { notes: 'Final', star: 5 as const, tags: ['private', 'final'] }
    const save = acceptSaves(first, { ...first, ...fields, version: 3 })
    const request = queueSidecarUpdate(path, draft, initial)
    await Promise.resolve()
    void queueSidecarUpdate(path, fields, initial)
    await request
    expect(save).toHaveBeenCalledTimes(2)
    return { first, fields, save }
  }

  it.each(['live', 'reload', 'none'])('compares consecutive saves with the durable prefix (%s)', async prefix => {
    const { first, fields, save } = await consecutiveSaves()
    if (prefix === 'live') labelPersistenceTracker.observeStatus(persistenceStatus('first', 2, 'pending'))
    else reload()
    const current = prefix === 'none' ? initial : first
    const pending = await restart(current, prefix === 'reload' ? [identity('first', 2)] : [])
    expect(pending).toMatchObject({ recovered: true, fields })
    expect(pending?.conflict).toBeUndefined()
    expect(save).toHaveBeenCalledTimes(2)
  })

  it('keeps the independent note if the reviewer accepts a replacement rating and tags after a partial restore', async () => {
    const { first, fields, save } = await consecutiveSaves()
    reload()
    const peer = { ...first, version: 3, star: 1 as const, tags: ['peer'] }
    const pending = await restart(peer, [identity('first', 2)])
    expect(pending?.conflict).toEqual(peer)
    expect(splitSidecarConflict(pending!)).toEqual({
      review: { star: fields.star, tags: fields.tags }, keep: { notes: fields.notes },
    })
    discardSidecarEdit(path)
    expect(pendingSidecarEdit(path)?.fields).toEqual({ notes: fields.notes })
    expect(save).toHaveBeenCalledTimes(2)
  })

  it('offers a missing note for review when a peer reused its revision after a partial restore', async () => {
    const first = { ...initial, version: 2, notes: 'Draft 1' }
    const second = { ...first, version: 3, notes: 'Draft 2' }
    const save = acceptSaves(first, second)
    await queueSidecarUpdate(path, { notes: first.notes }, initial)
    await queueSidecarUpdate(path, { notes: second.notes }, first)
    reload()
    const peer = { ...second, notes: 'Peer note', tags: ['peer'] }
    const pending = await restart(peer, [identity('first', 2)])
    expect(pending).toMatchObject({ conflict: peer, fields: { notes: second.notes } })
    expect(save).toHaveBeenCalledTimes(2)
  })

  it('removes a peer reversal from every pending save while retaining an independent rating', async () => {
    const { first, fields } = await consecutiveSaves()
    const peer = { ...first, version: 4, star: fields.star, tags: [...first.tags, 'peer'] }
    observeSidecarUpdate(path, peer, accepted(peer))
    expect(pendingSidecarChanges()).toEqual([{ path, star: fields.star }])
    reload()
    expect((await restart({ ...initial, version: 3 }))?.fields).toEqual({ star: fields.star })
  })

  it('keeps both baselines when a later peer event arrives before the second acknowledgement', async () => {
    const first = { ...initial, version: 2, notes: 'Draft' }
    const next = { ...first, version: 3, notes: 'Final' }
    const peer = { ...next, version: 4, tags: ['peer'] }
    const reply = deferred<SidecarMutationResponse>()
    acceptSaves(first).mockReturnValueOnce(reply.promise)
    await queueSidecarUpdate(path, { notes: first.notes }, initial)
    const request = queueSidecarUpdate(path, { notes: next.notes }, first)
    await Promise.resolve()
    observeSidecarUpdate(path, peer, accepted(peer))
    reply.resolve(accepted(next))
    await request
    reload()
    const current = { ...initial, version: 3, tags: ['another'] }
    expect(await restart(current)).toMatchObject({ recovered: true, fields: { notes: next.notes } })
  })

  it.each(['rejected', 'reload'])('honors a reversal during an unrelated submission (%s)', async outcome => {
    const first = { ...initial, version: 2, notes: 'Draft', tags: ['private', 'draft'] }
    const peer = { ...initial, version: 3 }
    const reply = deferred<SidecarMutationResponse>()
    acceptSaves(first).mockReturnValueOnce(reply.promise)
    await queueSidecarUpdate(path, { notes: first.notes, tags: first.tags }, initial)
    const request = queueSidecarUpdate(path, { star: 5 }, first)
    await Promise.resolve()
    observeSidecarUpdate(path, peer, accepted(peer))
    if (outcome === 'reload') reload()
    reply.reject(new FetchError(403, 'Read only', '/item'))
    expect(await request).toBe(false)
    if (outcome === 'reload') await restart(initial)
    expect(pendingSidecarChanges()).toEqual([{ path, star: 5 }])
  })

  it('keeps an unanswered draft in conflict when a peer cleared its baseline just before reload', async () => {
    const first = { ...initial, version: 2, notes: 'Draft' }
    const peer = { ...initial, version: 3 }
    const reply = deferred<SidecarMutationResponse>()
    acceptSaves(first).mockReturnValueOnce(reply.promise)
    await queueSidecarUpdate(path, { notes: first.notes }, initial)
    const request = queueSidecarUpdate(path, { notes: 'Final' }, first)
    await Promise.resolve()
    observeSidecarUpdate(path, peer, accepted(peer))
    reload()
    reply.reject(new FetchError(403, 'Read only', '/item'))
    await request
    await restart(initial)
    observeSidecarUpdate(path, initial)
    expect(pendingSidecarEdit(path)).toMatchObject({ fields: { notes: 'Final' }, conflict: initial })
  })

  it('does not turn an unchanged retry into a new recovery claim', async () => {
    const first = { ...initial, version: 2, notes: 'One edit' }
    acceptSaves(first)
      .mockResolvedValueOnce({ ...noopResponse('first', 0), sidecar: first })
    await queueSidecarUpdate(path, { notes: first.notes }, initial)
    await queueSidecarUpdate(path, { notes: first.notes }, first)
    expect(await restart({ ...initial, version: 3 }, [identity('first', 2)])).toBeNull()
  })

  it.each(['draft', 'rating', 'lost'])('hands off an accepted event while its reply is missing (%s)', async kind => {
    const first = { ...initial, version: 2, notes: 'Accepted' }
    const { save, reply } = mockDelayedPatch()
    const request = queueSidecarUpdate(path, { notes: first.notes }, initial)
    await Promise.resolve()
    const event = { ...accepted(first), mutation_id: save.mock.calls[0][2]!.idempotencyKey! }
    labelPersistenceTracker.observeMutation(path, event)
    observeSidecarUpdate(path, first, event)
    if (kind === 'rating') void queueSidecarUpdate(path, { star: 5 }, initial)
    if (kind === 'draft') draft({ notes: 'Latest' })
    reload()
    reply.resolve(event)
    await request
    const current = kind === 'lost' ? initial : { ...initial, version: 3 }
    const pending = await restart(current, kind === 'lost' ? [] : [identity('first', 3)])
    if (kind === 'rating') expect(pending?.fields).toEqual({ star: 5 })
    if (kind === 'lost') expect(pending?.fields).toEqual({ notes: 'Accepted' })
    if (kind === 'draft') {
      expect(pending?.fields).toEqual({ notes: 'Latest' })
      expect(pending?.baseline?.notes).toEqual('Accepted')
      expect(await retrySidecarEdit(path)).toBe(false)
      expect(pendingSidecarEdit(path)?.conflict).toEqual(current)
    }
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('preserves an earlier group baseline when the peer only edited a different field', async () => {
    const first = { ...initial, version: 2, tags: ['private', 'sky'] }
    const peer = { ...first, version: 3, notes: 'Peer' }
    const last = { ...peer, version: 4, tags: ['final'] }
    const save = acceptSaves(first, last)
    await queueSidecarUpdate(path, { tags: { add: ['sky'], remove: [] } }, initial)
    observeSidecarUpdate(path, peer, accepted(peer))
    await queueSidecarUpdate(path, { tags: last.tags }, peer)
    const pending = await restart({ ...initial, version: 5, notes: 'Other' })
    expect(pending?.fields).toEqual({ tags: ['final'] })
    expect(save).toHaveBeenCalledTimes(2)
  })

  it('keeps unrelated additions when the user accepts a peer removing one shared tag', async () => {
    const first = { ...initial, version: 2, tags: ['private', 'lake', 'boat'] }
    const peer = { ...first, version: 3, tags: ['private', 'boat'] }
    acceptSaves(first)
    await queueSidecarUpdate(path, { tags: first.tags }, initial)
    vi.spyOn(api, 'getSidecar').mockResolvedValueOnce(peer)
    await queueSidecarUpdate(path, { tags: { add: ['lake'], remove: [] } }, { ...first, version: undefined })
    expect(pendingSidecarEdit(path)?.conflict).toEqual(peer)
    discardSidecarEdit(path)
    expect((await restart(initial))?.fields).toEqual({ tags: { add: ['boat'], remove: [] } })
  })

  it('separates queued group changes from the tags already acknowledged in a live update', async () => {
    const first = { ...initial, version: 2, tags: ['lake'] }
    const { save, reply } = mockDelayedPatch()
    const request = queueSidecarUpdate(path, { tags: { add: ['lake'], remove: ['private'] } }, initial)
    await Promise.resolve()
    const event = { ...accepted(first), mutation_id: save.mock.calls[0][2]!.idempotencyKey! }
    labelPersistenceTracker.observeMutation(path, event)
    observeSidecarUpdate(path, first, event)
    const next = { tags: { add: ['boat'], remove: [] } }
    void queueSidecarUpdate(path, next, first)
    reload()
    reply.resolve(event)
    await request
    const pending = await restart({ ...initial, version: 3 }, [identity('first', 3)])
    expect(pending?.fields).toEqual(next)
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('refreshes a hidden tab only for its confirmed submission and coalesces peer changes', async () => {
    vi.useFakeTimers()
    const first = { ...initial, version: 2, notes: 'Accepted' }
    const peer = { ...initial, version: 3 }
    const store = vi.spyOn(window.sessionStorage, 'setItem')
    const { save, reply } = mockDelayedPatch()
    const request = queueSidecarUpdate(path, { notes: first.notes }, initial)
    await Promise.resolve()
    void queueSidecarUpdate(path, { star: 4 }, initial)
    const receipt = { ...accepted(first), mutation_id: save.mock.calls[0][2]!.idempotencyKey! }
    Object.assign(window.document, { hidden: true })
    window.document.dispatchEvent(new Event('visibilitychange'))
    const staged = () => takeSidecarRecovery('photos')[0]
    observeSidecarUpdate('/other.jpg', first, receipt)
    observeSidecarUpdate(path, first, accepted(first))
    observeSidecarUpdate(path, { ...first, notes: '' }, receipt)
    expect(staged().edits[0][1]).toEqual({ notes: 'Accepted', star: 4 })
    labelPersistenceTracker.observeMutation(path, receipt)
    observeSidecarUpdate(path, first, receipt)
    const acceptedCopy = staged()
    expect(acceptedCopy.edits[0][1]).toEqual({ star: 4 })
    expect(acceptedCopy.receipts[0][1].fields).toEqual({ notes: 'Accepted' })
    observeSidecarUpdate(path, peer, accepted(peer))
    expect(store).toHaveBeenCalledTimes(2)
    window.document.dispatchEvent(new Event('freeze'))
    expect(staged().receipts).toEqual([])
    expect(store).toHaveBeenCalledTimes(3)
    reply.reject(new Error('reply dropped'))
    save.mockResolvedValueOnce(accepted({ ...peer, version: 4, star: 4 }))
    await vi.advanceTimersByTimeAsync(1200)
    expect(await request).toBe(true)
    expect(save.mock.calls.map(([, patch]) => patch)).toEqual([
      { base_version: 1, set_notes: 'Accepted' }, { base_version: 3, set_star: 4 },
    ])
    controller.abort()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps a hidden draft only until the page resumes or enters the back-forward cache', () => {
    const visibility = (hidden: boolean) => {
      Object.assign(window.document, { hidden })
      window.document.dispatchEvent(new Event('visibilitychange'))
    }
    const cached = () => window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }))
    draft({ notes: 'Unsent' })
    switchSidecarColumn(alternate)
    visibility(true)
    expect(handoff()).toContain('Unsent')
    visibility(false)
    expect(handoff()).toBeNull()
    visibility(true)
    cached()
    expect(handoff()).toBeNull()
    visibility(false)
    cached()
    visibility(true)
    expect(handoff()).toBeNull()
    visibility(false)
    switchSidecarColumn(original)
    expect(pendingSidecarEdit(path)?.fields.notes).toBe('Unsent')
    discardSidecarEdit(path)
    visibility(true)
    expect(handoff()).toBeNull()
  })

  it('keeps two drafts for the same path separate across switches and a reload', async () => {
    const save = vi.spyOn(api, 'patchSidecar')
    draft({ notes: 'First image' })
    switchSidecarColumn(alternate)
    expect(syncStatusSnapshot().reviewPath).toBeUndefined()
    expect(syncStatusSnapshot().message).toContain('Original')
    expect(pendingSidecarEdit(path)).toBeNull()
    expect(await retrySidecarEdit(path)).toBe(false)
    const release = draft({ notes: 'Second image' })
    expect(pendingSidecarChanges()).toEqual([
      { path, imageColumn: 'Output', notes: 'Second image' },
      { path, imageColumn: 'Original', notes: 'First image' },
    ])
    try { reload(alternate) } finally { release() }
    expect(pendingSidecarEdit(path)?.fields.notes).toBe('Second image')
    discardSidecarEdit(path)
    switchSidecarColumn(original)
    expect(pendingSidecarEdit(path)?.fields.notes).toBe('First image')
    discardSidecarEdit(path)
    switchSidecarColumn(alternate)
    expect(pendingSidecarChanges()).toEqual([])
    expect(save).not.toHaveBeenCalled()
  })

  it('distinguishes named single-source tables without a shared-link column ID', () => {
    const source = { id: null, name: 'input' }
    reload(source)
    draft({ notes: 'Input' })
    reload({ id: null, name: 'output' })
    expect(pendingSidecarEdit(path)).toBeNull()
    expect(syncStatusSnapshot().message).toContain('input')
    reload(source)
    expect(pendingSidecarEdit(path)?.fields.notes).toBe('Input')
  })

  it('acknowledges an exact submission after returning but ignores obsolete reads', async () => {
    const submitted = { ...initial, notes: 'Submitted', version: 2 }
    const read = deferred<Sidecar>()
    vi.spyOn(api, 'getSidecar').mockReturnValueOnce(read.promise)
    const { save, reply } = mockDelayedPatch()
    const first = queueSidecarUpdate(path, { notes: submitted.notes }, initial)
    const second = queueSidecarUpdate('/next.jpg', { star: 4 })
    await Promise.resolve()
    expect(api.getSidecar).toHaveBeenCalledOnce()
    expect(save).toHaveBeenCalledOnce()
    switchSidecarColumn(alternate)
    switchSidecarColumn(original)
    read.resolve(initial)
    reply.resolve(accepted(submitted))
    expect(await Promise.all([first, second])).toEqual([false, false])
    expect(save).toHaveBeenCalledTimes(1)
    expect(pendingSidecarEdit(path)).toBeNull()
    expect(pendingSidecarEdit('/next.jpg')?.fields.star).toBe(4)
    expect(labelPersistenceTracker.snapshot().state).toBe('saving')
  })

  it.each(['missing', 'away', 'newer', 'saved', 'discarded'])(
    'keeps the exact acknowledgement after the returned photo matches the submission (%s)', async kind => {
      const first = { ...initial, version: 2, notes: 'First' }
      const next = { ...first, version: 3, notes: 'Next' }
      const { save, reply } = mockDelayedPatch()
      const request = queueSidecarUpdate(path, { notes: first.notes }, initial)
      await Promise.resolve()
      expect(save).toHaveBeenCalledOnce()
      switchSidecarColumn(alternate)
      switchSidecarColumn(original)
      if (kind === 'discarded') discardSidecarEdit(path)
      // A matching GET can clear the review before the original PATCH replies.
      observeSidecarUpdate(path, first)
      expect(pendingSidecarEdit(path)).toBeNull()
      if (kind === 'away') switchSidecarColumn(alternate)
      if (kind === 'newer') {
        save.mockResolvedValueOnce(accepted(next))
        await queueSidecarUpdate(path, { notes: next.notes }, first)
      }
      if (kind === 'saved') labelPersistenceTracker.observeStatus(persistenceStatus('first', 2))
      reply.resolve(accepted(first))
      await request
      reload(original)
      const pending = await restart(initial)
      if (kind === 'saved' || kind === 'discarded') expect(pending).toBeNull()
      else expect(pending?.fields).toEqual({ notes: kind === 'newer' ? 'Next' : 'First' })
      expect(save).toHaveBeenCalledTimes(kind === 'newer' ? 2 : 1)
    },
  )

  it.each(['draft', 'discarded', 'accepted'])('applies a late reply only to its original review (%s)', async kind => {
    const first = { ...initial, version: 2, notes: 'Accepted' }
    const peer = { ...initial, version: 3 }
    const { save, reply } = mockDelayedPatch()
    const request = queueSidecarUpdate(path, { notes: first.notes }, initial)
    await Promise.resolve()
    expect(save).toHaveBeenCalledOnce()
    if (kind === 'draft') draft({ notes: 'Later' })
    switchSidecarColumn(alternate)
    observeSidecarUpdate(path, peer, accepted(peer))
    switchSidecarColumn(original)
    if (kind === 'discarded') {
      discardSidecarEdit(path)
      draft({ notes: 'Fresh' }, peer)
    }
    switchSidecarColumn(alternate)
    switchSidecarColumn(original)
    reply.resolve(accepted(first))
    await request
    if (kind === 'accepted') expect(pendingSidecarEdit(path)).toBeNull()
    else if (kind === 'discarded') expect(pendingSidecarEdit(path)).toMatchObject({
      fields: { notes: 'Fresh' }, baseline: { notes: '' },
    })
    else {
      expect(pendingSidecarEdit(path)).toMatchObject({ fields: { notes: 'Later' }, baseline: { notes: 'Accepted' } })
      vi.spyOn(api, 'getSidecar').mockResolvedValueOnce(peer)
      await expect(retrySidecarEdit(path)).resolves.toBe(false)
      expect(pendingSidecarEdit(path)?.conflict).toEqual(peer)
    }
    expect(save).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('retires a late acknowledgement while preserving the next draft (%s)', async newer => {
    const submitted = { ...initial, notes: 'Submitted', version: 2 }
    const { save, reply } = mockDelayedPatch()
    const first = queueSidecarUpdate(path, { notes: submitted.notes }, initial)
    await Promise.resolve()
    expect(save).toHaveBeenCalledOnce()
    if (newer) draft({ notes: 'Revised', tags: ['boat'] })
    switchSidecarColumn(alternate)
    reply.resolve(accepted(submitted))
    expect(await first).toBe(false)
    expect(pendingSidecarEdit(path)).toBeNull()
    expect(syncStatusSnapshot().reviewPath).toBeUndefined()
    labelPersistenceTracker.observeStatus(persistenceStatus('first', 2))
    if (!newer) expect(syncStatusSnapshot().state).toBe('idle')
    reload(original)
    if (newer) {
      expect(pendingSidecarEdit(path)).toMatchObject({
        recovered: true, fields: { notes: 'Revised', tags: ['boat'] },
        baseline: { notes: 'Submitted', tags: ['private'] },
      })
    } else expect(pendingSidecarEdit(path)).toBeNull()
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('preserves the publication through transport retries and refreshes it for a new decision', async () => {
    const unbind = bindWorkspace('photos', 'http://gallery.test', vi.fn(), { source_column_id: 'a', source_publication: 'first' })
    vi.useFakeTimers()
    try {
      const save = vi.spyOn(api, 'patchSidecar')
        .mockRejectedValueOnce(new Error('connection lost'))
        .mockRejectedValueOnce(new FetchError(409, 'Conflict', '/item', { detail: 'image_column_changed' }))
        .mockResolvedValueOnce(accepted({ ...initial, notes: 'Submitted', version: 2 }))
      const request = queueSidecarUpdate(path, { notes: 'Submitted' }, initial)
      await vi.advanceTimersByTimeAsync(0)
      setImageSource({ source_column_id: 'a', source_publication: 'next' })
      await vi.advanceTimersByTimeAsync(1100)
      await expect(request).resolves.toBe(false)
      await expect(retrySidecarEdit(path)).resolves.toBe(true)
      expect(save.mock.calls.map(([, , opts]) => opts?.publication)).toEqual(['first', 'first', 'next'])
      expect(save.mock.calls[0][2]?.idempotencyKey).toEqual(save.mock.calls[1][2]?.idempotencyKey)
      expect(save.mock.calls[2][2]?.idempotencyKey).not.toEqual(save.mock.calls[1][2]?.idempotencyKey)
    } finally {
      unbind()
    }
  })

  it.each([false, true])('resumes queued writes only if the page stays open (leave %s)', async leave => {
    let resume!: FrameRequestCallback
    vi.stubGlobal('requestAnimationFrame', vi.fn((fn: FrameRequestCallback) => { resume = fn }))
    const save = vi.spyOn(api, 'patchSidecar').mockResolvedValue(accepted({ ...initial, version: 2, notes: 'Note' }))
    const request = queueSidecarUpdate(path, { notes: 'Note' }, initial)
    holdSidecarWrites()
    await Promise.resolve()
    expect(save).not.toHaveBeenCalled()
    if (leave) {
      window.dispatchEvent(new Event('pagehide'))
      expect(handoff()).toContain('Note')
    }
    resume(12)
    expect(await request).toBe(!leave)
    expect(save).toHaveBeenCalledTimes(leave ? 0 : 1)
  })

  it('does not retry a failed request after its image column has left', async () => {
    vi.useFakeTimers()
    const save = vi.spyOn(api, 'patchSidecar').mockRejectedValue(new Error('interrupted'))
    const first = queueSidecarUpdate(path, { notes: 'Pending' }, initial)
    await vi.advanceTimersByTimeAsync(1)
    switchSidecarColumn(alternate)
    await vi.runAllTimersAsync()
    expect(await first).toBe(false)
    expect(save).toHaveBeenCalledTimes(1)
    expect(pendingSidecarEdit(path)).toBeNull()
    switchSidecarColumn(original)
    expect(pendingSidecarEdit(path)?.fields.notes).toBe('Pending')
  })

  it.each([false, true])('checks interrupted acknowledgements only in their own column (durable %s)', async durable => {
    const changed = { ...initial, version: 2, notes: 'My change' }
    const save = vi.spyOn(api, 'patchSidecar').mockResolvedValue(accepted(changed))
    await queueSidecarUpdate(path, { notes: changed.notes }, initial)
    switchSidecarColumn(alternate)
    if (durable) labelPersistenceTracker.observeStatus(persistenceStatus('first', 2))
    reload(alternate)
    expect(await restart(initial)).toBeNull()
    expect(api.getSidecar).not.toHaveBeenCalled()
    expect(syncStatusSnapshot().reviewPath).toBeUndefined()
    switchSidecarColumn(original)
    const restored = await restart(initial)
    if (durable) expect(restored).toBeNull()
    else expect(restored).toMatchObject({ recovered: true, fields: { notes: changed.notes } })
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('offers only the latest local intent after reload and preserves independent tags across a new epoch', async () => {
    const first = { ...initial, version: 2, notes: 'First', tags: ['private', 'sky'] }
    const next = { ...first, version: 3, notes: 'Final', tags: [...first.tags, 'boat'] }
    const save = acceptSaves(first, next)
      .mockResolvedValueOnce({ ...response('second', 3), sidecar: next })
    await queueSidecarUpdate(path, { notes: 'First', tags: { add: ['sky'], remove: [] } }, initial)
    await queueSidecarUpdate(path, { notes: 'Final', tags: { add: ['boat'], remove: [] } }, first)
    expect(handoff()).toBeNull()
    window.dispatchEvent(new Event('pagehide'))
    expect(handoff()).toContain('Final')
    expect(handoff()).not.toContain('private')
    controller.abort()
    labelPersistenceTracker.reset()
    openTab()
    expect(handoff()).toBeNull()
    expect(pendingSidecarEdit(path)).toBeNull()
    const fields = { notes: 'Final', tags: { add: ['sky', 'boat'], remove: [] } }
    expect(await restart({ ...initial, version: 2, tags: ['private', 'peer'] }))
      .toMatchObject({ recovered: true, fields })
    expect(save).toHaveBeenCalledTimes(2)
    expect(await retrySidecarEdit(path)).toBe(true)
    expect(save.mock.calls[2][1]).toEqual({ base_version: 2, set_notes: 'Final', add_tags: ['sky', 'boat'] })
  })

  it.each([false, true])('applies a group change to an earlier replacement only if still missing (saved %s)', async saved => {
    const first = { ...initial, version: 2, tags: ['sun', 'boat'] }
    const next = { ...initial, version: 3, tags: ['boat', 'sky'] }
    const save = acceptSaves(first, next)
    const change = { add: ['sky'], remove: ['sun'] }
    await queueSidecarUpdate(path, { tags: first.tags }, initial)
    await queueSidecarUpdate(path, { tags: change }, first)
    if (saved) labelPersistenceTracker.observeStatus(persistenceStatus('first', 2, 'pending'))
    const proposal = await restart(saved ? first : initial)
    expect(proposal?.fields.tags).toEqual(saved ? change : ['boat', 'sky'])
    expect(save).toHaveBeenCalledTimes(2)
  })

  it.each([false, true])('checks a later draft against the tags it actually edited (replace %s)', async replace => {
    const first = { ...initial, version: 2, tags: ['private', 'sky'] }
    const save = acceptSaves(first)
      .mockResolvedValueOnce(response('second', 2))
    await queueSidecarUpdate(path, { tags: { add: ['sky'], remove: [] } }, initial)
    const release = draft({ tags: replace ? ['final'] : { add: [], remove: ['private'] } }, first)
    try { reload() } finally { release() }
    expect(await restart(initial)).toMatchObject({ recovered: true })
    expect(save).toHaveBeenCalledTimes(1)
    expect(await retrySidecarEdit(path)).toBe(true)
    const expected = replace ? { set_tags: ['final'] } : { add_tags: ['sky'], remove_tags: ['private'] }
    expect(save.mock.calls[1][1]).toEqual({ base_version: 1, ...expected })
  })

  it.each([1, 3])('recovers a single-photo replacement after a group edit at revision %s', async version => {
    const first = { ...initial, version: 2, tags: ['private', 'sky'] }
    const last = { ...initial, version: 3, tags: ['final'] }
    const save = acceptSaves(first, last)
      .mockResolvedValueOnce(response('second', version + 1))
    await queueSidecarUpdate(path, { tags: { add: ['sky'], remove: [] } }, initial)
    await queueSidecarUpdate(path, { tags: last.tags }, first)
    const current = { ...initial, version, notes: version > 1 ? 'Peer' : '' }
    expect(await restart(current)).toMatchObject({ recovered: true, fields: { tags: last.tags } })
    expect(save).toHaveBeenCalledTimes(2)
    expect(await retrySidecarEdit(path)).toBe(true)
    expect(save.mock.calls[2][1]).toEqual({ base_version: version, set_tags: ['final'] })
  })

  it.each(['confirmed', 'still present', 'replaced by a peer'])('avoids a stale review when %s', async reason => {
    const first = { ...initial, version: 2, notes: 'Mine' }
    const save = vi.spyOn(api, 'patchSidecar').mockResolvedValue(accepted(first))
    await queueSidecarUpdate(path, { notes: first.notes }, initial)
    if (reason === 'confirmed') {
      labelPersistenceTracker.observeStatus(persistenceStatus('first', 2))
      window.dispatchEvent(new Event('pagehide'))
      expect(handoff()).toBeNull()
    }
    const current = reason === 'replaced by a peer' ? { ...first, notes: 'Theirs' } : first
    expect(await restart(current)).toBeNull()
    expect(save).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('keeps a newer undo when a peer reuses the lost revision (epoch known %s)', async known => {
    const first = { ...initial, version: 2, notes: 'Temporary' }
    const save = vi.spyOn(api, 'patchSidecar').mockResolvedValue(accepted(first))
    await queueSidecarUpdate(path, { notes: first.notes }, initial)
    const release = draft({ notes: initial.notes }, first)
    try { reload() } finally { release() }
    const current = { ...initial, version: 2, tags: ['private', 'peer'] }
    if (known) labelPersistenceTracker.observeStatus(persistenceStatus('second', 0))
    observeSidecarUpdate(path, current)
    expect(await restart(current)).toBeNull()
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('exports outstanding edits once for the old workspace, excluding confirmed fields', async () => {
    const first = { ...initial, version: 2, notes: 'Read this' }
    const next = { ...first, version: 3, tags: ['private', 'lake'] }
    acceptSaves(first, next)
    await queueSidecarUpdate(path, { notes: first.notes }, initial)
    await queueSidecarUpdate(path, { tags: { add: ['lake'], remove: [] } }, first)
    const release = draft({ star: 4 }, next)
    try { reload() } finally { release() }
    expect(pendingSidecarChanges()).toEqual([{ path, notes: first.notes, tags: { add: ['lake'], remove: [] }, star: 4 }])
    labelPersistenceTracker.observeStatus(persistenceStatus('first', 3))
    expect(pendingSidecarChanges()).toEqual([{ path, star: 4 }])
  })
})

describe('LabelPersistenceTracker', () => {
  let tracker: LabelPersistenceTracker
  beforeEach(() => { tracker = new LabelPersistenceTracker() })

  it('routes explicit status refresh requests to the reconciliation owner', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeLabelPersistenceRefresh(listener)

    requestLabelPersistenceRefresh()
    unsubscribe()
    requestLabelPersistenceRefresh()

    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('deduplicates response/event reordering and saves only at the watermark', () => {
    const listener = vi.fn()
    tracker.subscribe(listener)

    tracker.observeMutation('/a.jpg', response('epoch-a', 2))
    tracker.observeAccepted('/a.jpg', identity('epoch-a', 2), 'pending', identity('epoch-a', 1))
    expect(tracker.snapshot()).toMatchObject({ state: 'saving', pendingCount: 1 })

    tracker.observeStatus(persistenceStatus('epoch-a', 1, 'pending'))
    expect(tracker.snapshot().state).toBe('saving')
    tracker.observeStatus(persistenceStatus('epoch-a', 2))
    expect(tracker.snapshot()).toMatchObject({ state: 'saved', pendingCount: 0 })
    expect(listener).toHaveBeenCalled()
  })

  it('tracks tabs independently while converging on one durable watermark', () => {
    const owner = new LabelPersistenceTracker()
    const remote = new LabelPersistenceTracker()
    owner.observeMutation('/a.jpg', response('epoch-a', 3))
    remote.observeAccepted('/a.jpg', identity('epoch-a', 3), 'pending', identity('epoch-a', 2))

    expect(owner.snapshot().state).toBe('saving')
    expect(remote.snapshot().state).toBe('saving')
    owner.observeStatus(persistenceStatus('epoch-a', 3))
    remote.observeStatus(persistenceStatus('epoch-a', 3))
    expect(owner.snapshot().state).toBe('saved')
    expect(remote.snapshot().state).toBe('saved')
  })

  it('shows the outstanding workspace batch when a tab opens after the peer edits', () => {
    const batch = { ...persistenceStatus('epoch-a', 4, 'pending'), pending_count: 2 }
    tracker.observeStatus(batch, 'health')
    expect(tracker.snapshot()).toMatchObject({ state: 'saving', pendingCount: 2 })

    // One replayed event can already be included in both status reports.
    tracker.observeAccepted('/a.jpg', identity('epoch-a', 8), 'pending', identity('epoch-a', 4))
    tracker.observeStatus(batch, 'sync')
    expect(tracker.snapshot().pendingCount).toBe(2)

    tracker.observeStatus(persistenceStatus('epoch-a', 8, 'pending'), 'event')
    expect(tracker.snapshot()).toMatchObject({ state: 'saving', pendingCount: 1 })
    tracker.observeStatus(persistenceStatus('epoch-a', 11), 'event')
    tracker.observeStatus(batch, 'health')
    expect(tracker.snapshot()).toMatchObject({ state: 'saved', pendingCount: 0 })
  })

  it('does not turn a workspace count into a local repair after a restart or reset', () => {
    tracker.observeStatus(persistenceStatus('epoch-a', 9, 'pending'), 'sync')
    expect(tracker.snapshot().state).toBe('saving')
    expect(tracker.observeStatus(persistenceStatus('epoch-b', 0), 'sync')).toEqual([])
    tracker.observeStatus(persistenceStatus('epoch-a', 9, 'pending'), 'event')
    expect(tracker.snapshot()).toMatchObject({ state: 'saved', pendingCount: 0 })

    tracker.observeStatus(persistenceStatus('epoch-b', 0, 'pending'), 'event')
    tracker.reset()
    expect(tracker.snapshot()).toMatchObject({ state: 'saved', pendingCount: 0 })
  })

  it('does not regress to Saving when the durable event beats its HTTP response', () => {
    tracker.observeStatus(persistenceStatus('epoch-a', 2))

    tracker.observeMutation('/a.jpg', response('epoch-a', 2))

    expect(tracker.snapshot()).toMatchObject({ state: 'saved', pendingCount: 0 })
  })

  it('keeps a no-op Pending response unsaved until server status catches up', () => {
    tracker.observeMutation('/a.jpg', noopResponse('epoch-a', 1))
    expect(tracker.snapshot()).toMatchObject({ state: 'saving', pendingCount: 1 })
    tracker.observeStatus(persistenceStatus('epoch-a', 1, 'pending'))
    expect(tracker.snapshot().state).toBe('saving')

    tracker.observeStatus(persistenceStatus('epoch-a', 2))
    expect(tracker.snapshot()).toMatchObject({ state: 'saved', pendingCount: 0 })
  })

  it('skips confirmation after a saved event but refreshes an old-epoch response immediately', () => {
    const refresh = vi.fn()
    onTestFinished(subscribeLabelPersistenceRefresh(refresh))
    tracker.observeMutation('/a.jpg', noopResponse('epoch-a', 1))
    tracker.observeStatus(persistenceStatus('epoch-a', 2), 'event')
    tracker.confirmPendingNoops()
    expect(refresh).not.toHaveBeenCalled()

    tracker.observeStatus(persistenceStatus('epoch-b', 0))
    tracker.observeMutation('/a.jpg', noopResponse('epoch-a', 2))
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(tracker.observeStatus(persistenceStatus('epoch-b', 0))).toEqual([
      { path: '/a.jpg', token: expect.any(Number) },
    ])
  })

  it('repairs a no-op Pending path when the server epoch changes', () => {
    tracker.observeMutation('/a.jpg', noopResponse('epoch-a', 1))

    const repairs = tracker.observeStatus(persistenceStatus('epoch-b', 0))

    expect(repairs.map(({ path }) => path)).toEqual(['/a.jpg'])
    expect(tracker.snapshot().state).toBe('saving')
  })

  it('returns affected paths for epoch repair and never compares cross-epoch ids', () => {
    tracker.observeMutation('/a.jpg', response('epoch-a', 40))
    tracker.observeMutation('/b.jpg', response('epoch-a', 41))

    const repair = tracker.observeStatus(persistenceStatus('epoch-b', 5))

    expect(new Set(repair.map(({ path }) => path))).toEqual(new Set(['/a.jpg', '/b.jpg']))
    expect(tracker.snapshot()).toMatchObject({ state: 'saving', bootEpoch: 'epoch-b' })
    tracker.acknowledgeRepairs(repair)
    expect(tracker.snapshot()).toMatchObject({ state: 'saved', bootEpoch: 'epoch-b' })
  })

  it('retains epoch repairs until the reconciliation owner acknowledges them', () => {
    tracker.observeMutation('/a.jpg', response('epoch-a', 40))

    tracker.observeStatus(persistenceStatus('epoch-b', 5)) // Health polling observes this first.
    const repair = tracker.observeStatus(persistenceStatus('epoch-b', 5))

    expect(repair.map(({ path }) => path)).toEqual(['/a.jpg'])
    tracker.acknowledgeRepairs(repair)
    expect(tracker.observeStatus(persistenceStatus('epoch-b', 5))).toEqual([])
  })

  it('does not let an older repair acknowledgement clear a newer epoch repair', () => {
    tracker.observeMutation('/a.jpg', response('epoch-a', 40))
    const firstRepair = tracker.observeStatus(persistenceStatus('epoch-b', 5))
    tracker.observeAccepted('/a.jpg', identity('epoch-b', 6), 'pending', identity('epoch-b', 5))
    const secondRepair = tracker.observeStatus(persistenceStatus('epoch-c', 1))

    tracker.acknowledgeRepairs(firstRepair)
    expect(tracker.snapshot().state).toBe('saving')
    expect(tracker.observeStatus(persistenceStatus('epoch-c', 1))).toEqual(secondRepair)

    tracker.acknowledgeRepairs(secondRepair)
    expect(tracker.snapshot().state).toBe('saved')
  })

  it('keeps failure actionable until a healthy status confirms recovery', () => {
    tracker.observeMutation('/a.jpg', response('epoch-a', 2))
    tracker.observeStatus(persistenceStatus('epoch-a', 1, 'failed'))
    expect(tracker.snapshot()).toMatchObject({ state: 'failed', error: 'disk full' })

    tracker.observeStatus(persistenceStatus('epoch-a', 2))
    expect(tracker.snapshot()).toMatchObject({ state: 'saved', error: null, pendingCount: 0 })
  })

  it('ignores delayed retired-epoch events after a failed sync-state transition', () => {
    const refresh = vi.fn()
    onTestFinished(subscribeLabelPersistenceRefresh(refresh))
    tracker.observeStatus(persistenceStatus('epoch-a', 3), 'sync')
    tracker.observeStatus(persistenceStatus('epoch-b', 0, 'failed'), 'sync')

    tracker.observeStatus(persistenceStatus('epoch-a', 3), 'event')
    tracker.observeAccepted(
      '/a.jpg',
      identity('epoch-a', 3),
      'saved',
      identity('epoch-a', 3),
    )

    expect(tracker.snapshot()).toMatchObject({
      state: 'failed',
      bootEpoch: 'epoch-b',
      error: 'disk full',
    })
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('requires sync-state confirmation to clear a same-epoch failure', () => {
    const refresh = vi.fn()
    onTestFinished(subscribeLabelPersistenceRefresh(refresh))

    tracker.observeStatus(persistenceStatus('epoch-a', 1, 'failed'), 'event')
    tracker.observeStatus(persistenceStatus('epoch-a', 1), 'health')
    tracker.observeStatus(persistenceStatus('epoch-a', 1), 'event')

    expect(tracker.snapshot()).toMatchObject({ state: 'failed', error: 'disk full' })
    expect(refresh).toHaveBeenCalledTimes(3)
    tracker.observeStatus(persistenceStatus('epoch-a', 1), 'sync')
    expect(tracker.snapshot()).toMatchObject({ state: 'saved', error: null })
  })
})
