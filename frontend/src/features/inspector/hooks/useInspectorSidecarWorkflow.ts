import { useCallback, useLayoutEffect, useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useUnsavedChangesWarning } from '../../../shared/hooks/useUnsavedChangesWarning'
import {
  bulkUpdateSidecars,
  currentSidecarColumn,
  discardSidecarEdit,
  holdSidecarWrites,
  pendingSidecarEdit,
  registerSidecarDraft,
  retrySidecarEdit,
  sidecarQueryKey,
  splitSidecarConflict,
  usePendingSidecarEdits,
  type SidecarDraftBatch,
} from '../../../api/items'
import type { BrowseItemPayload, Sidecar } from '../../../lib/types'
import {
  buildSidecarDraft,
  buildDirtySidecarDraftPatch,
  draftBaselines,
  draftItem,
  editsForReview,
  hasSemanticTagsChange,
  mergeAuthoritativeSidecarDraft,
  previousValues,
  sharedAnnotations,
  sharedTagChanges,
  type DraftItem,
  type SidecarDraft,
  type SidecarDraftDirtyFields,
} from './sidecarDraftGuards'

type Props = {
  path: string | null
  selectedPaths: string[]
  items: BrowseItemPayload[]
  scopeKey: string
  resetKey: string
  sourceKey: string
  multi: boolean
  sidecar: Sidecar | undefined
  onDraftChange?: (active: boolean) => void
  onActionStart?: () => void
}

type Draft = {
  owner: string
  column: ReturnType<typeof currentSidecarColumn>
  sourceKey: string
  paths: string[]
  baseline: SidecarDraft
  values: SidecarDraft
  dirty: SidecarDraftDirtyFields
  items: DraftItem[]
}

const clean = { notes: false, tags: false }

export function useInspectorSidecarWorkflow({
  path, selectedPaths, items, scopeKey, resetKey, sourceKey, multi, sidecar,
  onDraftChange, onActionStart,
}: Props) {
  const queryClient = useQueryClient()
  const paths = useMemo(() => !multi && path ? [path] : selectedPaths, [multi, path, selectedPaths])
  const { selected, blocked } = usePendingSidecarEdits(paths)
  const edit = !multi && path ? selected.get(path) : undefined
  const owner = JSON.stringify([scopeKey, path, selectedPaths])
  const [draft, setDraft] = useState<Draft | null>(null)
  const projected = useMemo(() => {
    if (multi) return items.map(item => draftItem(item.path, item, selected.get(item.path)))
    return path ? [draftItem(path, sidecar, edit)] : []
  }, [edit, items, multi, path, selected, sidecar])
  const shared = useMemo(() => multi ? sharedAnnotations(projected) : null, [multi, projected])
  const authoritative = shared ?? buildSidecarDraft(projected[0])
  const active = draft?.owner === owner ? draft : null
  const values = active
    ? mergeAuthoritativeSidecarDraft(active.values, authoritative, active.dirty)
    : authoritative
  const patch = useMemo(() => {
    if (!draft) return {}
    const fields = buildDirtySidecarDraftPatch(draft.values, draft.baseline, draft.dirty)
    if (draft.paths.length > 1 && fields.tags) {
      const changes = sharedTagChanges(draft.baseline.tags, fields.tags)
      if (changes.add.length || changes.remove.length) return { ...fields, tags: changes }
      delete fields.tags
    }
    if (draft.owner === owner && !multi) {
      if (fields.notes === authoritative.notes) delete fields.notes
      if (fields.tags && !hasSemanticTagsChange(draft.values.tags, authoritative.tags)) delete fields.tags
    }
    return fields
  }, [authoritative.notes, authoritative.tags, draft, multi, owner])
  const hasDraft = Object.keys(patch).length > 0
  useUnsavedChangesWarning(hasDraft, holdSidecarWrites)
  useLayoutEffect(() => {
    if (!hasDraft) return
    onDraftChange?.(true)
    return () => onDraftChange?.(false)
  }, [hasDraft, onDraftChange])

  const problems = useMemo(() => editsForReview(blocked), [blocked])
  const previous = useMemo(() => previousValues(problems), [problems])
  const problem = problems[0]?.[1]
  const textBlocked = Boolean(problem && (
    multi || problem.fields.notes !== undefined || problem.fields.tags !== undefined
  ))

  function change(field: keyof SidecarDraft, value: string) {
    if (!path) return
    const current = active ?? {
      owner, sourceKey, column: currentSidecarColumn(), paths, baseline: authoritative, dirty: clean, items: projected,
    }
    setDraft({
      ...current,
      values: { ...values, [field]: value },
      dirty: { ...current.dirty, [field]: true },
    })
  }

  const prepare = useCallback((): SidecarDraftBatch | null => {
    if (!draft || draft.sourceKey !== sourceKey || draft.column !== currentSidecarColumn() || !hasDraft) return null
    // Back/Forward can retire the folder before blur. The original paths
    // still own this edit unless the workspace or image source changed.
    const items = draft.owner === owner ? draftBaselines(draft.items, projected, draft.dirty) : draft.items
    return { paths: draft.paths, fields: patch, items }
  }, [draft, hasDraft, owner, patch, projected, sourceKey])
  useLayoutEffect(() => hasDraft ? registerSidecarDraft(prepare) : undefined, [hasDraft, prepare])

  const commit = useCallback(() => {
    if (!draft) return
    const request = prepare()
    setDraft(null)
    if (!request) return
    onActionStart?.()
    void bulkUpdateSidecars(request.paths, request.fields, request.items)
  }, [draft, onActionStart, prepare])

  // Navigation or a save error can replace or disable a focused field
  // without a blur event. Queue its draft before showing recovery actions.
  useLayoutEffect(() => {
    if (draft && (!active || textBlocked)) commit()
  }, [active, commit, draft, textBlocked])

  // Capture only on activation. A pending edit is immutable, and another
  // failed save may have joined the group since the button was pressed.
  function readDecision() {
    const values = problems.length ? problems.flat() : multi ? projected.map(item => item.star) : []
    return [sourceKey, owner, ...values]
  }

  function resolve(action: (path: string) => void) {
    // The queue can advance before React presents its next snapshot.
    if (problems.some(([path, edit]) => pendingSidecarEdit(path) !== edit)) return
    onActionStart?.()
    for (const [target] of problems) action(target)
  }

  return {
    pendingStar: multi ? projected[0]?.star : edit?.fields.star,
    mixedRatings: multi && projected.some((item) => item.star !== projected[0].star),
    ratingReview: textBlocked ? undefined : problem,
    notesState: {
      editorKey: owner,
      readDecision,
      editing: !!active || selected.size > 0,
      notes: values.notes,
      tags: values.tags,
      showConflictBanner: textBlocked,
      saveFailed: Boolean(problem?.failed),
      recovered: Boolean(problem?.recovered),
      mixedNotes: shared?.mixedNotes,
      mixedTags: shared?.mixedTags,
      onNotesChange: (value: string) => change('notes', value),
      onTagsChange: (value: string) => change('tags', value),
      onCommit: commit,
      onRetryLoad: () => {
        if (path) void queryClient.refetchQueries(
          { queryKey: sidecarQueryKey(path, resetKey), exact: true },
          { cancelRefetch: false },
        )
      },
      review: textBlocked && problem ? {
        paths: multi ? problems.map(([path]) => path) : [],
        selection: paths,
        remaining: blocked.length - problems.length,
        fields: splitSidecarConflict(problem).review,
        previous,
        saved: problem.conflict,
      } : undefined,
    },
    retry: () => resolve(retrySidecarEdit),
    discard: () => resolve(discardSidecarEdit),
  }
}
