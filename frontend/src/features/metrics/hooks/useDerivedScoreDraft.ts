import { useState } from 'react'
import type { BrowseFacetFields } from '../../../lib/types'
import type { DerivedMetricEvaluation } from '../model/derivedMetric'
import {
  applyDerivedMetricFormulaCode,
  createCategoricalDraftTerm,
  createDerivedMetricDraft,
  createNumericDraftTerm,
  derivedFacetFieldsFromDraft,
  derivedMetricEditorResetToken,
  suggestBonusValue,
  type DerivedMetricCategoricalDraftTerm,
  type DerivedMetricDraft,
  type DerivedMetricFormulaDiagnostics,
} from '../model/derivedMetricDraft'

type Row = { rowId: number }
type Bonus = DerivedMetricCategoricalDraftTerm & { chooseValue?: boolean }
type Formula = { text: string; diagnostics?: DerivedMetricFormulaDiagnostics }

function sameFields(a: { key: string }[], b: { key: string }[]) {
  return a.length === b.length && a.every((term, index) => term.key === b[index].key)
}

// Keep the same controls when a formula replaces terms in place. Ordinary edits
// and removals carry the existing row IDs with each surviving term.
function rows<T>(terms: T[], previous: Row[] = []) {
  let lastId = previous[previous.length - 1]?.rowId ?? 0
  return terms.map((term, index) => ({ ...term, rowId: previous[index]?.rowId ?? ++lastId }))
}

function editableDraft(
  draft: DerivedMetricDraft,
  previous?: { numericTerms: Row[]; categoricalTerms: Row[] },
) {
  return {
    ...draft,
    numericTerms: rows(draft.numericTerms, previous?.numericTerms),
    categoricalTerms: rows<Bonus>(draft.categoricalTerms, previous?.categoricalTerms),
  }
}

type EditableDraft = ReturnType<typeof editableDraft>

export function useDerivedScoreDraft({
  score,
  draftResetKey,
  metricKeys,
  categoricalKeys,
  categoricalValues,
  onFacetFieldsChange,
}: {
  score: DerivedMetricEvaluation
  draftResetKey: string
  metricKeys: string[]
  categoricalKeys: string[]
  categoricalValues: ReadonlyMap<string, string[]>
  onFacetFieldsChange?: (fields: BrowseFacetFields) => void
}) {
  const token = derivedMetricEditorResetToken(score, draftResetKey)
  const defaultKey = score.spec ? undefined : metricKeys[0]
  const initial = (previous?: EditableDraft) => ({
    token,
    defaultKey,
    draft: editableDraft(createDerivedMetricDraft(score.spec, metricKeys), previous),
    edited: false,
    formula: null as Formula | null,
  })
  const [editor, setEditor] = useState(() => initial())
  const { draft, formula } = editor
  if (editor.token !== token || (!editor.edited && editor.defaultKey !== defaultKey)) {
    // A restored or cleared score changes the draft before paint without
    // unmounting the focused controls or discarding settled previews.
    setEditor(initial(draft))
  } else if (draft.categoricalTerms.some((term) => term.chooseValue && categoricalValues.get(term.key)?.[0])) {
    // A requested field can arrive after Add. Use the same default before
    // paint, without overriding a value the user entered or cleared.
    const categoricalTerms = draft.categoricalTerms.map((term) => {
      const value = term.chooseValue && suggestBonusValue(term.key, categoricalValues, draft.categoricalTerms)
      return value ? { ...term, value, chooseValue: false } : term
    })
    setEditor({ ...editor, draft: { ...draft, categoricalTerms } })
  }

  const formulaApplied = formula?.diagnostics?.errors.length === 0
  function setFormula(next: Formula | null) {
    if (next && !editor.edited) onFacetFieldsChange?.(derivedFacetFieldsFromDraft(draft))
    setEditor({ ...editor, edited: editor.edited || !!next, formula: next })
  }
  function setDraft(next: EditableDraft, submitted?: Formula) {
    if (!editor.edited
      || !sameFields(next.numericTerms, draft.numericTerms)
      || !sameFields(next.categoricalTerms, draft.categoricalTerms)) {
      onFacetFieldsChange?.(derivedFacetFieldsFromDraft(next))
    }
    setEditor({
      ...editor,
      draft: next,
      edited: true,
      formula: submitted ?? (formulaApplied ? null : formula),
    })
  }

  function applyFormula(text: string) {
    const result = applyDerivedMetricFormulaCode(text, draft, { metricKeys, categoricalKeys })
    const submission = { text, diagnostics: result.diagnostics }
    if (result.applied) setDraft(editableDraft(result.draft, draft), submission)
    else setFormula(submission)
  }

  function addNumericTerm() {
    const numericTerms = [...draft.numericTerms, createNumericDraftTerm(metricKeys, draft.numericTerms)]
    setDraft({ ...draft, numericTerms: rows(numericTerms, draft.numericTerms) })
  }

  function addCategoricalTerm() {
    const bonus = createCategoricalDraftTerm(categoricalKeys, categoricalValues, draft.categoricalTerms)
    const categoricalTerms = [
      ...draft.categoricalTerms,
      { ...bonus, chooseValue: !bonus.value },
    ]
    setDraft({ ...draft, categoricalTerms: rows(categoricalTerms, draft.categoricalTerms) })
  }

  function updateCategoricalTerm(index: number, patch: Partial<DerivedMetricCategoricalDraftTerm>) {
    if (patch.key !== undefined && patch.key === draft.categoricalTerms[index]?.key) return
    const categoricalTerms = draft.categoricalTerms.map((term, position) => {
      if (position !== index) return term
      if (patch.key !== undefined) return { ...term, key: patch.key, value: '', chooseValue: true }
      return { ...term, ...patch, chooseValue: patch.value === undefined && term.chooseValue }
    })
    setDraft({ ...draft, categoricalTerms })
  }

  return {
    draft,
    edited: editor.edited,
    formula,
    formulaApplied,
    setFormula,
    setDraft,
    applyFormula,
    addNumericTerm,
    addCategoricalTerm,
    updateCategoricalTerm,
  }
}
