import { tagsEqual } from '../lib/tags'
import type { BrowseItemPayload, Sidecar, SidecarPatch } from '../lib/types'

export type TagChanges = { add: string[]; remove: string[] }
export type UpdateFields = Partial<Pick<Sidecar, 'star' | 'notes'>> & { tags?: string[] | TagChanges }
export type EditBaseline = Pick<BrowseItemPayload, 'star' | 'notes' | 'tags'> & { version?: number }

export type PendingSidecarEdit = {
  fields: UpdateFields
  baseline?: EditBaseline
  conflict?: Sidecar
  contested?: UpdateFields
  failed?: boolean
  recovered?: boolean
  recoveryRead?: { epoch: string | null; version: number }
  approved?: { fields: UpdateFields; baseline: Sidecar }
}

// Keep only what is needed to recognize an intervening change. In particular,
// a shared tag operation doesn't need any of the photo's independent tags.
export function editedBaseline(fields: UpdateFields, baseline?: EditBaseline): EditBaseline {
  const before: EditBaseline = {}
  if (fields.notes !== undefined) before.notes = baseline?.notes ?? ''
  if (fields.star !== undefined) before.star = baseline?.star ?? null
  if (fields.tags !== undefined) {
    const tags = baseline?.tags ?? []
    const change = fields.tags
    before.tags = Array.isArray(change) ? tags : tags.filter(t => change.add.includes(t) || change.remove.includes(t))
  }
  return before
}

export function buildPatch(fields: UpdateFields, version: number): SidecarPatch {
  const patch: SidecarPatch = { base_version: version }
  if (Object.prototype.hasOwnProperty.call(fields, 'star')) {
    patch.set_star = fields.star ?? null
  }
  if (Object.prototype.hasOwnProperty.call(fields, 'notes')) {
    patch.set_notes = fields.notes ?? ''
  }
  if (Array.isArray(fields.tags)) {
    patch.set_tags = fields.tags
  } else if (fields.tags) {
    if (fields.tags.add.length) patch.add_tags = fields.tags.add
    if (fields.tags.remove.length) patch.remove_tags = fields.tags.remove
  }
  return patch
}

function normalizeTags(values: string[] | null | undefined): string[] {
  const tags = new Set<string>()
  for (const value of values ?? []) {
    const tag = typeof value === 'string' ? value.trim() : ''
    if (tag) tags.add(tag)
  }
  return [...tags]
}

export function applyTagChanges(current: string[], change?: UpdateFields['tags']): string[] {
  if (!change) return current
  if (Array.isArray(change)) return change
  const remove = new Set(change.remove)
  return normalizeTags([...current.filter((tag) => !remove.has(tag)), ...change.add])
}

// A single-photo edit specifies all tags. A multi-edit only changes the
// shared tags the user actually added or removed, even during a queued save.
export function mergeFields(previous: UpdateFields | undefined, patch: UpdateFields): UpdateFields {
  const fields = { ...previous, ...patch }
  const change = patch.tags
  if (!previous?.tags || !change || Array.isArray(change)) return fields
  fields.tags = Array.isArray(previous.tags)
    ? applyTagChanges(previous.tags, change)
    : {
      add: applyTagChanges(previous.tags.add, change),
      remove: applyTagChanges(previous.tags.remove, { add: change.remove, remove: change.add }),
    }
  return fields
}

// A second field may have been started before or after the first save.
// Preserve what the user saw when they first edited each field. A mixture
// of revisions needs a fresh comparison before it can authorize a PATCH.
export function mergeBaseline(previous: PendingSidecarEdit | undefined, patch: UpdateFields, incoming?: EditBaseline) {
  if (!previous?.baseline || !incoming) return previous?.baseline ?? incoming
  const { fields, baseline } = previous
  if (baseline.version !== undefined && baseline.version === incoming.version) return baseline
  const notes = patch.notes !== undefined && fields.notes === undefined
  const tags = patch.tags !== undefined && fields.tags === undefined
  const star = patch.star !== undefined && fields.star === undefined
  if (!notes && !tags && !star) return baseline
  return {
    notes: notes ? incoming.notes : baseline.notes,
    tags: tags ? incoming.tags : baseline.tags,
    star: star ? incoming.star : baseline.star,
  }
}

// Match a server event against the actual fields, including an explicit clear.
// A tag delta leaves unrelated tags alone. A replacement also checks their order.
export function isEditSatisfied(fields: UpdateFields, current: Sidecar): boolean {
  if (Object.prototype.hasOwnProperty.call(fields, 'star') && (fields.star ?? null) !== (current.star ?? null)) return false
  if (Object.prototype.hasOwnProperty.call(fields, 'notes') && (fields.notes ?? '') !== (current.notes ?? '')) return false
  const tags = fields.tags
  if (!tags) return true
  const existing = normalizeTags(current.tags)
  if (Array.isArray(tags)) return tagsEqual(normalizeTags(tags), existing)
  return normalizeTags(tags.add).every(tag => existing.includes(tag))
    && normalizeTags(tags.remove).every(tag => !existing.includes(tag))
}

export function remainingFields(latest: UpdateFields, sent: UpdateFields): UpdateFields {
  const next: UpdateFields = {}
  if (latest.notes !== undefined && latest.notes !== sent.notes) next.notes = latest.notes
  if (latest.star !== undefined && latest.star !== sent.star) next.star = latest.star
  const tags = latest.tags
  const prior = sent.tags
  if (!tags || tags === prior) return next
  if (prior && !Array.isArray(tags) && !Array.isArray(prior)) {
    // Group edits accumulate. Only new or reversed operations remain.
    const add = tags.add.filter(tag => !prior.add.includes(tag))
    const remove = tags.remove.filter(tag => !prior.remove.includes(tag))
    if (add.length || remove.length) next.tags = { add, remove }
  } else if (!Array.isArray(tags) || !Array.isArray(prior) || !tagsEqual(tags, prior)) {
    next.tags = tags
  }
  return next
}

// Acknowledgement advances only the fields sent. Apply the same rule in
// the live queue, when parking a column and when leaving the page.
export function afterSubmission(latest: PendingSidecarEdit, sent: PendingSidecarEdit, sidecar: Sidecar) {
  const fields = remainingFields(latest.fields, sent.fields)
  if (!Object.keys(fields).length) return
  const baseline = mergeBaseline({ fields: sent.fields, baseline: sidecar }, fields, latest.baseline)
  return { fields, baseline }
}
