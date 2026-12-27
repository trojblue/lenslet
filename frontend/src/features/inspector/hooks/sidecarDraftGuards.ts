import type { PendingSidecarEdit } from '../../../api/items'
import type { BrowseItemPayload, Sidecar } from '../../../lib/types'

export type SidecarDraft = {
  notes: string
  tags: string
}

export type SidecarDraftDirtyFields = {
  notes: boolean
  tags: boolean
}

export type SidecarDraftPatch = {
  notes?: string
  tags?: string[]
}

type Annotation = Pick<Sidecar, 'notes' | 'tags'>
export type BulkDraftItem = Annotation & Pick<BrowseItemPayload, 'path' | 'version' | 'star'>

// An earlier batch can finish while the next draft is open. Advance each
// revision only if the edited fields still match what the user started with.
export function bulkDraftBaselines(
  original: BulkDraftItem[],
  current: BulkDraftItem[],
  dirty: SidecarDraftDirtyFields,
) {
  if (original === current) return original
  return original.map((item, index) => {
    const latest = current[index]
    if (latest?.path !== item.path || latest.version === undefined) return item
    if (item.version !== undefined && item.version >= latest.version) return item
    if (dirty.notes && item.notes !== latest.notes) return item
    if (dirty.tags && !tagsEqual(item.tags, latest.tags)) return item
    return latest
  })
}

// Review conflicts individually. Retry and discard can cover several failed
// photos only when the preview shows every edit. A batch shares one tag change.
export function editsForReview(blocked: readonly [string, PendingSidecarEdit][]) {
  const first = blocked[0]?.[1]
  if (!first || first.conflict) return blocked.slice(0, 1)
  const { notes, tags, star } = first.fields
  return blocked.filter(([, edit]) => edit.failed
    && edit.fields.notes === notes && edit.fields.tags === tags && edit.fields.star === star)
}

export function buildSidecarDraft(sidecar: Annotation | undefined): SidecarDraft {
  return {
    notes: sidecar?.notes ?? '',
    tags: (sidecar?.tags ?? []).join(', '),
  }
}

export function sharedAnnotations(items: readonly Annotation[]) {
  const first = items[0]
  const mixedNotes = items.some((item) => item.notes !== first.notes)
  const tags = [...new Set(first?.tags)].filter((tag) => items.every((item) => item.tags.includes(tag)))
  return {
    notes: mixedNotes ? '' : first?.notes ?? '',
    tags: tags.join(', '),
    mixedNotes,
    mixedTags: items.some((item) => item.tags.length !== tags.length),
  }
}

export function sharedTagChanges(previous: string, tags: string[]) {
  const before = new Set(parseSidecarTags(previous))
  const next = new Set(tags)
  return {
    add: [...next].filter((tag) => !before.has(tag)),
    remove: [...before].filter((tag) => !next.has(tag)),
  }
}

export function parseSidecarTags(value: string): string[] {
  return value
    .split(/[,\t\r\n]+/)
    .map((tag) => tag.trim())
    .filter(Boolean)
}

export function pastedTagList(text: string, value: string, start: number, end: number): string {
  const tags = [...new Set(parseSidecarTags(text))]
  if (!tags.length) return ''
  const before = value.slice(0, start)
  const after = value.slice(end)
  // Keep tags immediately outside the selection separate from pasted cells.
  const prefix = /[^,\s]\s*$/.test(before) ? ', ' : before.endsWith(',') ? ' ' : ''
  const suffix = /^\s*[^,\s]/.test(after) ? (after.startsWith(' ') ? ',' : ', ') : ''
  return prefix + tags.join(', ') + suffix
}

export function mergeAuthoritativeSidecarDraft(
  current: SidecarDraft,
  authoritative: SidecarDraft,
  dirty: SidecarDraftDirtyFields,
): SidecarDraft {
  return {
    notes: dirty.notes ? current.notes : authoritative.notes,
    tags: dirty.tags ? current.tags : authoritative.tags,
  }
}

function tagsEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export function hasSemanticNotesChange(currentNotes: string, baselineNotes: string): boolean {
  return currentNotes !== baselineNotes
}

export function hasSemanticTagsChange(currentTags: string, baselineTags: string): boolean {
  return !tagsEqual(parseSidecarTags(currentTags), parseSidecarTags(baselineTags))
}

export function buildDirtySidecarDraftPatch(
  current: SidecarDraft,
  baseline: SidecarDraft,
  dirty: SidecarDraftDirtyFields,
): SidecarDraftPatch {
  const patch: SidecarDraftPatch = {}
  if (dirty.notes && hasSemanticNotesChange(current.notes, baseline.notes)) {
    patch.notes = current.notes
  }
  if (dirty.tags && hasSemanticTagsChange(current.tags, baseline.tags)) {
    patch.tags = parseSidecarTags(current.tags)
  }
  return patch
}
