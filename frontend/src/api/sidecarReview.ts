import type { PendingSidecarEdit } from './items'
import type { Sidecar } from '../lib/types'

type UpdateFields = PendingSidecarEdit['fields']
type TagChanges = Exclude<UpdateFields['tags'], string[] | undefined>

export function tagsEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

// A group tag edit can touch many photos with different private tags. A
// peer removing a tag on one photo only contests adding that particular tag.
export function splitTagChanges(changes: TagChanges, before: string[], current: string[]) {
  const keep: TagChanges = { add: [], remove: [] }
  const review: TagChanges = { add: [], remove: [] }
  for (const action of ['add', 'remove'] as const) {
    for (const tag of changes[action]) {
      const present = current.includes(tag)
      if (present === (action === 'add')) continue
      const target = present === before.includes(tag) ? keep : review
      target[action].push(tag)
    }
  }
  return { keep, review }
}

// A peer can revert to the original value while the user is deciding.
// Suppress fields that agree, but keep any renewed disagreement explicit.
export function splitChanges({ fields, baseline, contested }: PendingSidecarEdit, current: Sidecar) {
  const keep: UpdateFields = {}
  const review: UpdateFields = {}
  if (!baseline) return { keep, review: fields }
  if (fields.notes !== undefined && fields.notes !== current.notes) {
    const target = contested?.notes !== undefined || (baseline.notes ?? '') !== current.notes ? review : keep
    target.notes = fields.notes
  }
  if (fields.star !== undefined && fields.star !== (current.star ?? null)) {
    const target = contested?.star !== undefined || (baseline.star ?? null) !== (current.star ?? null) ? review : keep
    target.star = fields.star
  }
  if (Array.isArray(fields.tags)) {
    if (!tagsEqual(fields.tags, current.tags)) {
      const target = contested?.tags || !tagsEqual(baseline.tags ?? [], current.tags) ? review : keep
      target.tags = fields.tags
    }
  } else if (fields.tags) {
    const tags = splitTagChanges(fields.tags, baseline.tags ?? [], current.tags)
    if (tags.keep.add.length || tags.keep.remove.length) keep.tags = tags.keep
    if (tags.review.add.length || tags.review.remove.length) review.tags = tags.review
  }
  return { keep, review }
}

// A recovered draft has no authority to save. If another writer edited the
// same field, show that decision first. Matching fields need no further action.
export function recoveredDecision(
  edit: PendingSidecarEdit, current: Sidecar, epoch: string | null,
): PendingSidecarEdit | null {
  const { review, keep } = splitChanges(edit, current)
  const recoveryRead = { epoch, version: current.version }
  const { baseline } = edit
  if (Object.keys(review).length) {
    return {
      fields: edit.fields, baseline, recoveryRead, conflict: current,
      contested: { ...edit.contested, ...review },
    }
  }
  return Object.keys(keep).length ? { fields: keep, baseline: current, recoveryRead, failed: true, recovered: true } : null
}
