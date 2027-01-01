import { tagsEqual } from '../lib/tags'
import {
  editedBaseline, mergeFields, type EditBaseline, type PendingSidecarEdit, type UpdateFields as Fields,
} from './sidecarEdits'
import type { LabelPersistenceSnapshot } from './labelPersistence'
import type { AcceptedEventIdentity, Sidecar, SidecarMutationResponse } from '../lib/types'

export type AcceptedAnnotation = {
  fields: Fields
  before: EditBaseline
  epoch: string
  eventId: number | null
  version: number
}

export type PeerAnnotation = { event: AcceptedEventIdentity; sidecar: Sidecar }

// A later tag replacement supersedes the entire list. A group operation
// only supersedes earlier additions and removals of the same tags. Keep a
// prior replacement as the starting list until its own event reaches disk.
export function independentFields(previous: Fields, next: Fields): Fields {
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

// Compare a peer's list with our final intent. Only retain changes to tags
// that still agree, never a replacement that would remove their additions.
function agreedTags(latest: Fields['tags'], current: string[], submitted?: Fields['tags']) {
  if (!latest) return
  const choices = [latest]
  if (submitted) choices.push(mergeFields({ tags: latest }, { tags: submitted }).tags!)
  if (choices.some(tags => Array.isArray(tags) && tagsEqual(tags, current))) return
  const intended = choices.map(tags => new Set(Array.isArray(tags) ? tags : tags.add))
  const present = new Set(current)
  return (tag: string) => intended.some(tags => tags.has(tag) === present.has(tag))
}

export class SidecarReceipts {
  private readonly writes = new Map<string, AcceptedAnnotation[]>()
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

  // Any prefix of consecutive saves can reach disk. Keep each event's own
  // baseline until the watermark tells us which suffix needs reconciliation.
  remember(path: string, write: AcceptedAnnotation) {
    const first = this.writes.get(path)?.[0]
    if (first && first.epoch !== write.epoch) {
      this.retain(path, old => old.epoch === write.epoch ? old.fields : independentFields(old.fields, write.fields))
    }
    if (this.covered(write)) return
    const writes = this.writes.get(path)
    if (writes) writes.push(write)
    else this.writes.set(path, [write])
  }

  accept(path: string, edit: PendingSidecarEdit, response: SidecarMutationResponse, peer?: PeerAnnotation) {
    // An unchanged PATCH can share a batch's pending status. Keep the
    // original write's event identity for the subsequent watermark.
    if (response.persistence !== 'pending'
      || (!response.accepted_event && response.sidecar.version === edit.baseline?.version)) {
      if (peer) this.observePeer(path, peer)
      return
    }
    const epoch = response.accepted_event?.boot_epoch ?? response.durable_watermark.boot_epoch
    // A matching GET after a column switch can unblock the next save
    // before this reply arrives. Insert late acknowledgements in revision
    // order without searching the pending sequence on every ordinary save.
    const writes = this.writes.get(path)
    const newer = (write: AcceptedAnnotation) => write.epoch === epoch
      ? write.version > response.sidecar.version : write.epoch === this.epoch
    const later = writes?.length && newer(writes[writes.length - 1]) ? writes.splice(writes.findIndex(newer)) : []
    this.remember(path, {
      fields: edit.fields,
      before: editedBaseline(edit.fields, edit.baseline),
      epoch,
      eventId: response.accepted_event?.event_id ?? null,
      version: response.sidecar.version,
    })
    if (peer) this.observePeer(path, peer)
    for (const write of later) this.remember(path, write)
  }

  private covered({ epoch, eventId }: AcceptedAnnotation) {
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

  observePeer(path: string, { event, sidecar }: PeerAnnotation, submitted?: Fields) {
    const precedes = (write: AcceptedAnnotation) => write.epoch === event.boot_epoch
      && write.version < sidecar.version && (write.eventId === null || write.eventId < event.event_id)
    // A peer can retract an entire field or a single shared tag. Remove it
    // throughout the pending sequence so an older edit cannot resurface.
    let latest: Fields = {}
    for (const write of this.writes.get(path) ?? []) {
      if (precedes(write)) latest = mergeFields(latest, write.fields)
    }
    // A peer may already see the next submission before our reply. Defer
    // only changes it can explain, even if we leave before the reply.
    const agrees = agreedTags(latest.tags, sidecar.tags, submitted?.tags)
    this.retain(path, write => {
      if (!precedes(write)) return write.fields
      const fields = { ...write.fields }
      if (latest.notes !== sidecar.notes && submitted?.notes !== sidecar.notes) delete fields.notes
      const rating = sidecar.star ?? null
      if (latest.star !== rating && submitted?.star !== rating) delete fields.star
      if (fields.tags && agrees) {
        const tags = tagChanges(fields.tags, write.before.tags ?? [])
        const add = tags.add.filter(agrees)
        const remove = tags.remove.filter(agrees)
        if (add.length || remove.length) fields.tags = { add, remove }
        else delete fields.tags
      }
      return fields
    })
  }

  discard(path: string, fields: Fields) {
    this.retain(path, write => {
      const old = write.fields
      if (fields.tags && !Array.isArray(fields.tags) && Array.isArray(old.tags)) {
        const tags = tagChanges(old.tags, write.before.tags ?? [])
        return independentFields({ ...old, tags }, fields)
      }
      return independentFields(old, fields)
    })
  }

  private retain(path: string, select: (write: AcceptedAnnotation) => Fields) {
    const writes = this.writes.get(path)
    if (!writes) return
    const kept: AcceptedAnnotation[] = []
    for (const write of writes) {
      const fields = select(write)
      if (fields === write.fields) kept.push(write)
      else if (Object.keys(fields).length) {
        kept.push({ ...write, fields, before: editedBaseline(fields, write.before) })
      }
    }
    if (kept.length) this.writes.set(path, kept)
    else this.writes.delete(path)
  }

  *unconfirmed(): Iterable<[string, AcceptedAnnotation]> {
    for (const [path, writes] of this.writes) {
      for (const write of writes) yield [path, write]
    }
  }

  settle(path: string, epoch: string) {
    const pending = this.get(path)?.filter(write => write.epoch === epoch)
    if (pending?.length) this.writes.set(path, pending)
    else this.writes.delete(path)
  }
}
