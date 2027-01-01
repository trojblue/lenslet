import { applyTagChanges, type EditBaseline, type PendingSidecarEdit } from '../../../api/sidecarEdits'
import { tagsEqual } from '../../../lib/tags'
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
export type DraftItem = Annotation & Pick<BrowseItemPayload, 'path' | 'version' | 'star'>

// The value shown when typing starts can include a save still in flight.
// Use it for both the editor and the comparison if a peer later reverts it.
export function draftItem(path: string, saved?: EditBaseline, edit?: PendingSidecarEdit): DraftItem {
  const source = edit?.conflict ?? saved
  const star = edit?.fields.star
  return {
    path,
    version: saved?.version,
    star: star !== undefined ? star : saved?.star ?? null,
    notes: edit?.fields.notes ?? source?.notes ?? '',
    tags: applyTagChanges(source?.tags ?? [], edit?.fields.tags),
  }
}

// An earlier save can finish while the next draft is open. Advance each
// revision only if the edited fields still match what the user started with.
export function draftBaselines(
  original: DraftItem[],
  current: DraftItem[],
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

type TagEdit = PendingSidecarEdit['fields']['tags']

function sameTagEdit(a: TagEdit, b: TagEdit) {
  if (a === b) return true
  if (!a || !b) return false
  if (Array.isArray(a)) return Array.isArray(b) && tagsEqual(a, b)
  return !Array.isArray(b) && tagsEqual(a.add, b.add) && tagsEqual(a.remove, b.remove)
}

// Review conflicts individually. Save and discard can cover several images
// only when the preview shows every edit, including after a batch is restored.
export function editsForReview(blocked: readonly [string, PendingSidecarEdit][]) {
  const first = blocked[0]?.[1]
  if (!first || first.conflict || first.approved) return blocked.slice(0, 1)
  const { notes, tags, star } = first.fields
  return blocked.filter(([, edit]) => edit.failed && !edit.conflict && !edit.approved && edit.recovered === first.recovered
    && edit.fields.notes === notes && edit.fields.star === star && sameTagEdit(edit.fields.tags, tags))
}

// Show the original value only when a draft would replace something.
// A peer may have edited it since. The server still compares each baseline.
export function previousValues(group: readonly [string, PendingSidecarEdit][]) {
  const first = group[0]?.[1]
  if (!first || first.conflict) return
  const { fields } = first
  type Before = PendingSidecarEdit['baseline']
  function value(read: (baseline: Before) => string) {
    const initial = read(first.baseline)
    if (group.some(([, edit]) => read(edit.baseline) !== initial)) return null
    return initial || undefined
  }
  return {
    notes: fields.notes === undefined ? undefined : value(old => old?.notes ?? ''),
    tags: Array.isArray(fields.tags) ? value(old => old?.tags?.join(', ') ?? '') : undefined,
    rating: fields.star === undefined ? undefined : value(old => old?.star ? String(old.star) : ''),
  }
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

export function pastedTagList(text: string, value: string, start: number, end: number): string | null {
  const parsed = parseSidecarTags(text)
  // Let the browser paste a single fragment or delimiter into a tag.
  // Lists from another Inspector need the same boundaries as spreadsheet cells.
  if (parsed.length < 2 && !/[\t\r\n]/.test(text)) return null
  const tags = [...new Set(parsed)]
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
