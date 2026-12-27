import { useCallback, useLayoutEffect, useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useUnsavedChangesWarning } from '../../../shared/hooks/useUnsavedChangesWarning'
import {
  applyTagChanges,
  bulkUpdateSidecars,
  discardSidecarEdit,
  queueSidecarUpdate,
  retrySidecarEdit,
  sidecarQueryKey,
  splitSidecarConflict,
  usePendingSidecarEdits,
  type PendingSidecarEdit,
} from '../../../api/items'
import type { BrowseItemPayload, Sidecar } from '../../../lib/types'
import {
  buildSidecarDraft,
  buildDirtySidecarDraftPatch,
  bulkDraftBaselines,
  editsForReview,
  hasSemanticTagsChange,
  mergeAuthoritativeSidecarDraft,
  sharedAnnotations,
  sharedTagChanges,
  type BulkDraftItem,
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
  sourceKey: string
  paths: string[]
  baseline: SidecarDraft
  values: SidecarDraft
  dirty: SidecarDraftDirtyFields
  sidecar?: Sidecar
  items: BulkDraftItem[]
}

const clean = { notes: false, tags: false }

function annotatedValues(
  saved: { notes?: string | null; tags?: string[] } | undefined,
  edit: PendingSidecarEdit | undefined,
) {
  const source = edit?.conflict ?? saved
  return {
    notes: edit?.fields.notes ?? source?.notes ?? '',
    tags: applyTagChanges(source?.tags ?? [], edit?.fields.tags),
  }
}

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
  const projected = useMemo(() => multi ? items.map((item) => {
    const pending = selected.get(item.path)
    const star = pending?.fields.star
    return {
      path: item.path,
      version: item.version,
      star: star !== undefined ? star : item.star ?? null,
      ...annotatedValues(item, pending),
    }
  }) : [], [items, multi, selected])
  const shared = useMemo(() => multi ? sharedAnnotations(projected) : null, [multi, projected])
  const authoritative = shared ?? buildSidecarDraft(annotatedValues(sidecar, edit))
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
  useUnsavedChangesWarning(hasDraft)
  useLayoutEffect(() => {
    if (!hasDraft) return
    onDraftChange?.(true)
    return () => onDraftChange?.(false)
  }, [hasDraft, onDraftChange])

  const problems = useMemo(() => editsForReview(blocked), [blocked])
  const problem = problems[0]?.[1]
  const textBlocked = Boolean(problem && (
    multi || problem.fields.notes !== undefined || problem.fields.tags !== undefined
  ))

  function change(field: keyof SidecarDraft, value: string) {
    if (!path) return
    const current = active ?? {
      owner, sourceKey, paths, baseline: authoritative, dirty: clean, sidecar, items: projected,
    }
    setDraft({
      ...current,
      values: { ...values, [field]: value },
      dirty: { ...current.dirty, [field]: true },
    })
  }

  const commit = useCallback(() => {
    if (!draft) return
    const { paths, baseline, dirty } = draft
    setDraft(null)
    // Back/Forward can retire the folder before blur. The original paths
    // still own this edit unless the workspace or image source changed.
    if (draft.sourceKey !== sourceKey || !Object.keys(patch).length) return
    onActionStart?.()
    if (paths.length > 1) {
      const items = draft.owner === owner ? bulkDraftBaselines(draft.items, projected, dirty) : draft.items
      void bulkUpdateSidecars(paths, patch, items)
      return
    }
    // A previous save can finish while the next field has focus. Advance
    // only when the fields being edited still match their original values.
    const changed = (dirty.notes && baseline.notes !== authoritative.notes)
      || (dirty.tags && baseline.tags !== authoritative.tags)
    const base = draft.owner === owner && !changed ? sidecar : draft.sidecar
    void queueSidecarUpdate(paths[0], patch, base)
  }, [
    authoritative.notes, authoritative.tags, draft, onActionStart,
    owner, patch, projected, sidecar, sourceKey,
  ])

  // Navigation or a save error can replace or disable a focused field
  // without a blur event. Queue its draft before showing recovery actions.
  useLayoutEffect(() => {
    if (draft && (!active || textBlocked)) commit()
  }, [active, commit, draft, textBlocked])

  function retry() {
    onActionStart?.()
    for (const [target] of problems) void retrySidecarEdit(target)
  }

  function discard() {
    onActionStart?.()
    for (const [target] of problems) discardSidecarEdit(target)
  }

  return {
    pendingStar: multi ? projected[0]?.star : edit?.fields.star,
    mixedRatings: multi && projected.some((item) => item.star !== projected[0].star),
    ratingReview: textBlocked ? undefined : problem,
    notesState: {
      editorKey: owner,
      notes: values.notes,
      tags: values.tags,
      showConflictBanner: textBlocked,
      saveFailed: Boolean(problem?.failed),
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
        fields: splitSidecarConflict(problem).review,
        saved: problem.conflict,
      } : undefined,
    },
    retry,
    discard,
  }
}
