import type { PendingSidecarEdit } from './items'
import type { LabelPersistenceSnapshot } from './labelPersistence'
import type { AcceptedEventIdentity, Sidecar, SidecarMutationResponse } from '../lib/types'
import { editedBaseline } from './sidecarRecovery'

export type AcceptedAnnotation = {
  fields: PendingSidecarEdit['fields']
  before: NonNullable<PendingSidecarEdit['baseline']>
  epoch: string
  eventId: number | null
  version: number
}

export type PeerAnnotation = { event: AcceptedEventIdentity; sidecar: Sidecar }

type LocalWrite = AcceptedAnnotation & {
  // Keep references to the last group edit only while this page is open.
  // If the user next replaces every tag, its original order matters.
  group?: { before: string[]; after: string[] }
}
type Fields = AcceptedAnnotation['fields']

function inheritTagBaseline(old: LocalWrite, write: LocalWrite) {
  const before = write.group?.before ?? write.before.tags
  const after = old.group?.after ?? old.fields.tags
  const original = old.group?.before ?? old.before.tags
  if (!before || !original || !Array.isArray(after) || after.length !== before.length
    || !after.every((tag, index) => tag === before[index])) return
  if (write.group) write.group.before = original
  else if (Array.isArray(write.fields.tags)) write.before.tags = original
}

// A later tag replacement supersedes the entire list. A group operation
// only supersedes earlier additions and removals of the same tags. Keep a
// prior replacement as the starting list until its own event reaches disk.
function remainingFields(previous: Fields, next: Fields): Fields {
  const fields = { ...previous }
  if (next.notes !== undefined) delete fields.notes
  if (next.star !== undefined) delete fields.star
  if (Array.isArray(next.tags)) delete fields.tags
  else if (next.tags && fields.tags && !Array.isArray(fields.tags)) {
    const touched = new Set([...next.tags.add, ...next.tags.remove])
    const add = fields.tags.add.filter(tag => !touched.has(tag))
    const remove = fields.tags.remove.filter(tag => !touched.has(tag))
    if (add.length || remove.length) fields.tags = { add, remove }
    else delete fields.tags
  }
  return fields
}

function tagChanges(tags: NonNullable<Fields['tags']>, before: string[]) {
  if (!Array.isArray(tags)) return tags
  const previous = new Set(before)
  const after = new Set(tags)
  return { add: tags.filter(tag => !previous.has(tag)), remove: before.filter(tag => !after.has(tag)) }
}

// A peer can reverse one part of an edit while the server is still saving
// the batch. Only the user's remaining changes belong in a recovery offer.
function afterPeer(write: LocalWrite, current: Sidecar): Fields {
  const fields = { ...write.fields }
  if (fields.notes !== current.notes) delete fields.notes
  if (fields.star !== (current.star ?? null)) delete fields.star
  const tags = fields.tags
  if (!tags) return fields
  const before = write.before.tags ?? []
  const shared = current.tags
  const after = Array.isArray(tags) ? tags : write.group?.after
  if (after && after.length === shared.length && after.every((tag, i) => tag === shared[i])) {
    return fields
  }
  // A later list can include another reviewer's independent tags. Retain
  // membership changes only, never restore the old list on top of theirs.
  const change = tagChanges(tags, before)
  const present = new Set(shared)
  const add = change.add.filter(tag => present.has(tag))
  const remove = change.remove.filter(tag => !present.has(tag))
  if (add.length || remove.length) fields.tags = { add, remove }
  else delete fields.tags
  return fields
}

// A server acknowledgement can precede the write to disk. Keep only the
// latest local intent for each field, never another reviewer's event.
export class SidecarReceipts {
  private readonly writes = new Map<string, LocalWrite[]>()
  private epoch: string | null = null
  private watermark = 0
  private restored: ReadonlyMap<string, number> = new Map()

  get(path: string) { return this.writes.get(path) }
  get size() { return this.writes.size }

  interrupted(epoch: string | null): boolean {
    if (!epoch) return false
    for (const writes of this.writes.values()) {
      if (writes.some(write => write.epoch !== epoch)) return true
    }
    return false
  }

  remember(path: string, write: LocalWrite) {
    const remaining: LocalWrite[] = []
    for (const old of this.writes.get(path) ?? []) {
      // Consecutive edits may all roll back together. Remember where this
      // field started unless an intervening change supplied a new baseline.
      if (old.epoch === write.epoch) {
        if (write.fields.notes !== undefined && old.fields.notes === write.before.notes) {
          write.before.notes = old.before.notes
        }
        if (write.fields.star !== undefined && old.fields.star === write.before.star) {
          write.before.star = old.before.star
        }
        if (write.fields.tags) inheritTagBaseline(old, write)
      }
      const fields = remainingFields(old.fields, write.fields)
      if (Object.keys(fields).length) {
        const group = write.fields.tags ? undefined : old.group
        remaining.push({ ...old, fields, group, before: editedBaseline(fields, old.before) })
      }
    }
    if (!this.covered(write)) remaining.push(write)
    if (remaining.length) this.writes.set(path, remaining)
    else this.writes.delete(path)
  }

  accept(path: string, edit: PendingSidecarEdit, response: SidecarMutationResponse, peer?: PeerAnnotation) {
    if (response.persistence !== 'pending') return
    // An unchanged PATCH can share a batch's pending status. Keep the
    // original write's event identity for the subsequent watermark.
    if (!response.accepted_event && response.sidecar.version === edit.baseline?.version) return
    const epoch = response.accepted_event?.boot_epoch ?? response.durable_watermark.boot_epoch
    // A matching GET after a column switch can unblock the next save
    // before this reply arrives. Fold in revision order so the newest
    // intent survives while its baseline still includes the earlier edit.
    const writes = this.writes.get(path)
    const newer = writes?.findIndex(write => write.epoch === epoch
      ? write.version > response.sidecar.version : write.epoch === this.epoch) ?? -1
    const later = writes && newer >= 0 ? writes.splice(newer) : []
    this.remember(path, {
      fields: edit.fields,
      before: editedBaseline(edit.fields, edit.baseline),
      group: edit.fields.tags && !Array.isArray(edit.fields.tags)
        ? { before: edit.baseline?.tags ?? [], after: response.sidecar.tags } : undefined,
      epoch,
      eventId: response.accepted_event?.event_id ?? null,
      version: response.sidecar.version,
    })
    if (peer) this.observePeer(path, peer)
    for (const write of later) this.remember(path, write)
  }

  private covered({ epoch, eventId }: LocalWrite) {
    if (eventId === null) return false
    return eventId <= (epoch === this.epoch ? this.watermark : this.restored.get(epoch) ?? 0)
  }

  confirm({ bootEpoch, durableEventId, state, restored }: LabelPersistenceSnapshot) {
    const advanced = this.epoch !== bootEpoch || this.watermark !== durableEventId || this.restored !== restored
    this.epoch = bootEpoch
    this.watermark = durableEventId
    this.restored = restored
    if (!bootEpoch) this.writes.clear()
    if (!advanced && state !== 'saved') return
    for (const [path, writes] of this.writes) {
      const pending = writes.filter(write => write.eventId === null
        ? write.epoch !== bootEpoch || state !== 'saved'
        : !this.covered(write))
      if (!pending.length) this.writes.delete(path)
      else if (pending.length < writes.length) this.writes.set(path, pending)
    }
  }

  observePeer(path: string, { event, sidecar }: PeerAnnotation) {
    this.retain(path, write => {
      if (write.epoch !== event.boot_epoch || sidecar.version <= write.version
        || (write.eventId !== null && event.event_id <= write.eventId)) return write.fields
      return afterPeer(write, sidecar)
    })
  }

  discard(path: string, fields: Fields) {
    this.retain(path, write => {
      const old = write.fields
      if (fields.tags && !Array.isArray(fields.tags) && Array.isArray(old.tags)) {
        const tags = tagChanges(old.tags, write.before.tags ?? [])
        return remainingFields({ ...old, tags }, fields)
      }
      return remainingFields(old, fields)
    })
  }

  private retain(path: string, select: (write: LocalWrite) => Fields) {
    const writes = this.writes.get(path)
    if (!writes) return
    const kept: LocalWrite[] = []
    for (const write of writes) {
      const fields = select(write)
      if (fields === write.fields) kept.push(write)
      else if (Object.keys(fields).length) {
        const group = fields.tags === write.fields.tags ? write.group : undefined
        kept.push({ ...write, fields, before: editedBaseline(fields, write.before), group })
      }
    }
    if (kept.length) this.writes.set(path, kept)
    else this.writes.delete(path)
  }

  *unconfirmed(): Iterable<[string, AcceptedAnnotation]> {
    for (const [path, writes] of this.writes) {
      for (const { group: _, ...write } of writes) yield [path, write]
    }
  }

  settle(path: string, epoch: string) {
    const pending = this.get(path)?.filter(write => write.epoch === epoch)
    if (pending?.length) this.writes.set(path, pending)
    else this.writes.delete(path)
  }
}
