import { Check, Plus, Sigma, Trash2 } from 'lucide-react'
import React, { useCallback, useMemo, useRef } from 'react'
import type {
  BrowseFacetsPayload,
  BrowseFacetFields,
  BrowseItemPayload,
  DerivedMetricSpec,
  MetricDisplayNames,
} from '../../../lib/types'
import { isDerivedMetricKey } from '../../../lib/metrics'
import { getMetricDisplayName } from '../../../lib/metricDisplay'
import {
  derivedMetricDefinitionIdentity,
  type DerivedMetricEvaluation,
} from '../model/derivedMetric'
import {
  buildDerivedMetricFormulaCode,
  buildDerivedMetricSpecFromDraft,
  collectCategoricalValuesByKey,
  derivedFacetFieldsFromDraft,
  evaluateDerivedMetricDraft,
  suggestCategoricalCase,
  type DerivedMetricFormulaDiagnostics,
  type DerivedMetricCategoricalDraftTerm,
  type DerivedMetricNumericDraftTerm,
} from '../model/derivedMetricDraft'
import { computeHistogramFromValues, type Histogram } from '../model/histogram'
import {
  collectMetricValuesByKey,
  getMetricValues,
  metricHistogramFromFacet,
} from '../model/metricValues'
import { useDerivedScoreDraft } from '../hooks/useDerivedScoreDraft'
import { useTermFocus } from '../hooks/useTermFocus'
import Dropdown, { type DropdownOption } from '../../../shared/ui/Dropdown'
import DerivedMetricMiniHistogram from './DerivedMetricMiniHistogram'
import FacetHeading, { FacetRetryButton } from './FacetHeading'
import ScoreFormula from './ScoreFormula'
import {
  facetFieldQueryState,
  resolveFacetFieldState,
  useFacetFieldPresentation,
  usePrepaintEffect,
  type FacetFieldQueryStates,
  type FacetFieldState,
  type FacetQueryState,
} from '../model/facetPresentation'

interface DerivedScoreCardProps {
  active?: boolean
  items: BrowseItemPayload[]
  metricKeys: string[]
  categoricalKeys: string[]
  metricDisplayNames?: MetricDisplayNames | null
  facets?: BrowseFacetsPayload | null
  facetsState?: FacetQueryState
  facetFieldStates?: FacetFieldQueryStates
  onRetry?: () => void
  populationItemsComplete?: boolean
  presentationResetKey?: string
  resultKey?: string
  draftResetKey?: string
  derivedMetric: DerivedMetricEvaluation
  appliedScoreHistogram?: Histogram | null
  backendAuthoritative?: boolean
  rankDisabledReason?: string | null
  sortedByScore?: boolean
  onApplyDerivedMetric: (spec: DerivedMetricSpec | null) => void
  onRankByDerivedMetric: (spec: DerivedMetricSpec) => void
  onFacetFieldsChange?: (fields: BrowseFacetFields) => void
}

const MISSING_VALUE_OPTIONS = [
  { value: 'invalid', label: 'Require value' },
  { value: 'zero', label: 'Missing = 0' },
]

export default function DerivedScoreCard(props: DerivedScoreCardProps): JSX.Element {
  return <DerivedScoreCardEditor key={props.draftResetKey} {...props} />
}

function DerivedScoreCardEditor({
  active = true,
  items,
  metricKeys,
  categoricalKeys,
  draftResetKey = 'default',
  metricDisplayNames,
  facets = null,
  facetsState = 'settled',
  facetFieldStates,
  onRetry,
  populationItemsComplete = true,
  presentationResetKey = 'default',
  resultKey = presentationResetKey,
  derivedMetric,
  appliedScoreHistogram,
  backendAuthoritative = false,
  rankDisabledReason = null,
  sortedByScore = false,
  onApplyDerivedMetric,
  onRankByDerivedMetric,
  onFacetFieldsChange,
}: DerivedScoreCardProps): JSX.Element {
  const sourceMetricKeys = useMemo(() => metricKeys.filter((key) => !isDerivedMetricKey(key)), [metricKeys])
  const nameRef = useRef<HTMLInputElement>(null)
  const results = useRef<HTMLDivElement>(null)
  const scoreChart = useRef<HTMLDivElement>(null)
  const categoricalValuesByKey = useMemo(() => {
    if (!active) return new Map<string, string[]>()
    const values = populationItemsComplete
      ? collectCategoricalValuesByKey(items, categoricalKeys)
      : new Map<string, string[]>()
    categoricalKeys.forEach((key) => {
      const facet = facets?.categoricals[key]
      if (facet) values.set(key, facet.values.map((entry) => entry.value).filter((value) => value.trim()))
    })
    return values
  },
    [active, categoricalKeys, facets, items, populationItemsComplete],
  )
  const {
    draft, edited, formula, formulaApplied, setFormula, setDraft, applyFormula,
    addNumericTerm, addCategoricalTerm, updateCategoricalTerm,
  } = useDerivedScoreDraft({
    score: derivedMetric,
    draftResetKey,
    metricKeys: sourceMetricKeys,
    categoricalKeys,
    categoricalValues: categoricalValuesByKey,
    onFacetFieldsChange,
  })
  const numericMetricOptions = useMemo(() => [
    { value: '', label: 'Metric', keywords: ['metric'] },
    ...sourceMetricKeys.map((key) => ({
      value: key,
      label: getMetricDisplayName(key, metricDisplayNames),
      keywords: [key],
    })),
  ], [metricDisplayNames, sourceMetricKeys])
  const categoricalKeyOptions = useMemo(() => [
    { value: '', label: 'Field', keywords: ['field'] },
    ...categoricalKeys.map((key) => ({
      value: key,
      label: key,
      keywords: [key],
    })),
  ], [categoricalKeys])
  const generatedFormula = useMemo(() => buildDerivedMetricFormulaCode(draft), [draft])
  const formulaDiagnostics = formula?.diagnostics ?? null
  const draftBuild = useMemo(() => buildDerivedMetricSpecFromDraft(draft), [draft])
  const draftIdentity = useMemo(() => derivedMetricDefinitionIdentity(draftBuild.spec), [draftBuild.spec])
  const matchesApplied = draftIdentity !== null && draftIdentity === derivedMetric.definitionIdentity
  // The saved definition and a new draft share a metric key. Only a matching
  // definition may use the applied scores, normalized over the whole query.
  const applied = backendAuthoritative && matchesApplied && derivedMetric.status === 'valid'
    ? derivedMetric : null
  const draftRankState = useMemo(() => {
    if (!active || applied) return { disabledReason: rankDisabledReason, evaluation: applied }
    return evaluateDerivedMetricDraft(draftBuild, {
      items,
      metricKeys: sourceMetricKeys,
      categoricalKeys,
      rankDisabledReason,
    })
  }, [active, applied, categoricalKeys, draftBuild, items, rankDisabledReason, sourceMetricKeys])
  const formulaDiagnosticText = useMemo(
    () => formatFormulaDiagnostics(formulaDiagnostics),
    [formulaDiagnostics],
  )
  const draftFacetFields = useMemo(() => derivedFacetFieldsFromDraft(draft), [draft])
  const numericTermKeys = draftFacetFields.metric_keys
  const categoricalTermKeys = draftFacetFields.categorical_keys
  const histogramsByMetric = useMemo(
    () => active
      ? buildNumericTermHistograms({
          facets,
          facetsState,
          facetFieldStates,
          items,
          metricKeys: numericTermKeys,
          availableMetricKeys: sourceMetricKeys,
          populationItemsComplete,
        })
      : new Map<string, DerivedHistogram>(),
    [
      active,
      facetFieldStates,
      facets,
      facetsState,
      items,
      numericTermKeys,
      sourceMetricKeys,
      populationItemsComplete,
    ],
  )
  const backendSchemaReason = !draftRankState.evaluation
    || draftRankState.evaluation.status === 'unavailable'
    || draftRankState.evaluation.status === 'invalid'
    ? draftRankState.disabledReason
    : null
  const rankReason = backendAuthoritative
    ? rankDisabledReason ?? backendSchemaReason
    : draftRankState.disabledReason
  // The applied histogram covers the same matches in any order. An
  // unsaved draft can only use the rows that have been loaded.
  const distribution = applied?.scoreScope === 'query_filtered' ? appliedScoreHistogram : null
  const scorePreview = useMemo(() => {
    if (!active) return null
    const evaluation = draftRankState.evaluation
    if (!evaluation?.key || evaluation.status !== 'valid') return null
    if (distribution) return { key: evaluation.key, histogram: distribution }
    const valuesByKey = collectMetricValuesByKey(applied ? items : evaluation.items, [evaluation.key])
    return {
      key: evaluation.key,
      histogram: computeHistogramFromValues(getMetricValues(valuesByKey, evaluation.key), 32),
    }
  }, [active, applied, draftRankState.evaluation, items, distribution])
  const categoricalTermStates = useMemo(() => new Map(categoricalTermKeys.map((key) => {
    const values = categoricalValuesByKey.get(key) ?? []
    return [key, resolveCategoricalTermState({
      key,
      values,
      facets,
      facetsState,
      facetFieldStates: categoricalKeys.includes(key) ? facetFieldStates : undefined,
      populationItemsComplete,
    })]
  })), [
    categoricalTermKeys,
    categoricalKeys,
    categoricalValuesByKey,
    facetFieldStates,
    facets,
    facetsState,
    populationItemsComplete,
  ])
  const distributionFailed = !!applied?.key && facetFieldStates?.metrics[applied.key] === 'error'
  const scorePreviewState = resolveScorePreviewState({
    histogram: scorePreview?.histogram ?? null,
    populationItemsComplete,
    projectionFailed: facetFieldStates?.projectionFailed || distributionFailed,
    requiredStates: [
      ...Array.from(histogramsByMetric.values(), (entry) => entry.state),
      ...categoricalTermKeys.map((key) => categoricalTermStates.get(key) ?? 'pending'),
    ],
  })
  const unavailableInputs = draftRankState.evaluation?.status === 'unavailable' && facetsState !== 'pending'
    ? [
      ...draftRankState.evaluation.missingMetricKeys,
      ...draftRankState.evaluation.missingCategoricalKeys,
    ].sort()
    : []
  const unavailableReason = unavailableInputs.length ? `Unavailable inputs: ${unavailableInputs.join(', ')}.` : null

  const previewKey = scorePreview?.key ?? 'Derived score preview'
  const hasInputs = sourceMetricKeys.length > 0 || categoricalKeys.length > 0
  const canEdit = hasInputs || !!derivedMetric.spec || edited
  // A sort can reuse every source histogram while the next page and its
  // scores are still pending. Keep the old score and its status together.
  const waitingForScores = backendAuthoritative && matchesApplied
    && facetsState === 'pending' && !facetFieldStates?.retrying
  const previewState = active && canEdit && !waitingForScores ? scorePreviewState : 'pending'
  const sampleSize = populationItemsComplete || distribution || applied?.validCount === 0
    || previewState === 'pending' || previewState === 'error' ? null : items.length
  const activeStatusText = matchesApplied
    ? formatActiveDerivedMetricStatus(derivedMetric, sampleSize, distribution?.count)
    : null
  // Formula edits can change the name and several terms at once. Present the
  // inputs, labels, generated formula and distributions from a single response.
  const { presentation, retained } = useFacetFieldPresentation({
    key: previewKey,
    state: previewState,
    value: {
      draft,
      histogramsByMetric,
      categoricalValuesByKey,
      categoricalTermStates,
      numericMetricOptions,
      categoricalKeyOptions,
      metricDisplayNames,
      rankReason,
      ranked: sortedByScore && matchesApplied && derivedMetric.status === 'valid',
      histogram: scorePreview?.histogram ?? null,
      verifiedScore: !!distribution && !distributionFailed && !facetFieldStates?.projectionFailed,
      distributionFailed,
      generatedFormula,
      submission: formulaApplied ? formula : null,
      errors: draftBuild.errors,
      unavailableReason,
      excluded: applied ? 0 : draftRankState.evaluation?.invalidCount ?? 0,
      sampleSize,
      emptyLabel: !items.length
        ? matchesApplied ? 'No matching images' : 'No loaded images to preview'
        : sampleSize != null ? 'No scores in loaded images' : 'No scores to preview',
      feedback: rankReason ?? activeStatusText,
    },
  }, resultKey)
  const preview = presentation.value
  const retry = presentation.state === 'error' && onRetry
    ? { run: onRetry, retained, retrying: facetFieldStates?.retrying }
    : undefined
  // Only a new submission can be updating. A folder refresh keeps the
  // settled formula, even if the submitted shorthand had different spacing.
  const formulaUpdating = formulaApplied && preview.submission !== formula
  const formulaCode = formula && (!formulaApplied || formulaUpdating) ? formula.text : preview.generatedFormula
  const formulaDirty = !!formula && !formulaApplied
  const formulaWarning = formulaDirty
    ? formulaDiagnosticText ?? (formulaCode.trim() ? 'Update terms to preview your changes.' : 'Enter a formula or revert your edit.')
    : null
  const errors = Object.entries(preview.errors)
  const applyDisabledReason = errors[0]?.[1] ?? preview.unavailableReason ?? undefined
  const ranked = preview.ranked && !formulaDirty
  const feedback = preview.unavailableReason ?? preview.feedback
  const numeric = useTermFocus('numeric', preview.draft.numericTerms.length, active)
  const categorical = useTermFocus('categorical', preview.draft.categoricalTerms.length, active)
  usePrepaintEffect(() => {
    if (formulaApplied && !formulaUpdating && results.current?.contains(document.activeElement)) {
      results.current.scrollIntoView({ block: 'nearest' })
    }
  }, [formulaApplied, formulaUpdating])
  const updateNumericTerm = (index: number, patch: Partial<DerivedMetricNumericDraftTerm>) => {
    const numericTerms = draft.numericTerms.map((term, i) => i === index ? { ...term, ...patch } : term)
    setDraft({ ...draft, numericTerms })
  }
  const removeNumericTerm = (index: number) => {
    numeric.focusAfterEdit(index)
    setDraft({ ...draft, numericTerms: draft.numericTerms.filter((_, i) => i !== index) })
  }
  const removeCategoricalTerm = (index: number) => {
    categorical.focusAfterEdit(index)
    setDraft({ ...draft, categoricalTerms: draft.categoricalTerms.filter((_, i) => i !== index) })
  }

  if (!canEdit && (!retained || facetsState !== 'pending')) {
    return (
      <div className="ui-card" data-derived-score-card>
        <h2 className="ui-section-title">Derived Score</h2>
        <p className="mt-2 text-muted" role="status">
          {facetsState === 'pending' ? 'Loading fields…'
            : facetsState === 'error' ? 'Could not load score inputs.'
              : 'No score inputs in this view.'}
        </p>
      </div>
    )
  }

  return (
    <div className="ui-card" data-derived-score-card>
      <FacetHeading title="Derived Score" retry={preview.distributionFailed ? undefined : retry} />

      <div className="space-y-1">
        <div className="score-fields">
          <label htmlFor="derived-score-name">
            <span className="ui-label">Score name</span>
            <input
              id="derived-score-name"
              ref={nameRef}
              data-derived-score-name
              className="ui-input w-full"
              value={preview.draft.name}
              readOnly={retained}
              onChange={(event) => setDraft({ ...draft, name: event.currentTarget.value })}
            />
          </label>
          <label htmlFor="derived-score-intercept">
            <span className="ui-label">Intercept</span>
            <input
              id="derived-score-intercept"
              data-derived-score-intercept
              {...fieldValidation(preview.errors, 'intercept')}
              type="text"
              inputMode="decimal"
              autoComplete="off"
              spellCheck={false}
              className="ui-input ui-number w-full"
              value={preview.draft.intercept}
              readOnly={retained}
              onChange={(event) => setDraft({ ...draft, intercept: event.currentTarget.value })}
            />
          </label>
        </div>

        <div ref={numeric.group}>
          <div className="flex items-center justify-between gap-2">
            <div className="ui-subsection-title">Numeric terms</div>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              aria-disabled={retained || undefined}
              onClick={retained ? undefined : () => {
                numeric.focusAfterEdit(draft.numericTerms.length)
                addNumericTerm()
              }}
              disabled={!sourceMetricKeys.length}
              aria-label="Add numeric term"
              title="Add numeric term"
            >
              <Plus size={12} aria-hidden="true" />
              <span>Add</span>
            </button>
          </div>
          {preview.draft.numericTerms.length ? (
            <div className="space-y-1">
              {preview.draft.numericTerms.map((term, index) => (
                <DerivedNumericTermRow
                  key={term.rowId}
                  errors={preview.errors}
                  unavailable={!!preview.unavailableReason && !preview.numericMetricOptions.some(({ value }) => value === term.key)}
                  index={index}
                  term={term}
                  candidate={term.key.trim()
                    ? preview.histogramsByMetric.get(term.key.trim()) ?? {
                        histogram: null,
                        state: 'pending',
                      }
                    : { histogram: null, state: 'empty' }}
                  metricOptions={preview.numericMetricOptions}
                  metricDisplayNames={preview.metricDisplayNames}
                  requestedKey={draft.numericTerms[index]?.key.trim()}
                  retained={retained}
                  onChange={(patch) => updateNumericTerm(index, patch)}
                  onRemove={() => removeNumericTerm(index)}
                />
              ))}
            </div>
          ) : null}
        </div>

        <div ref={categorical.group}>
          <div className="flex items-center justify-between gap-2">
            <div className="ui-subsection-title">Categorical bonuses</div>
            <button
              type="button"
              className="btn btn-xs btn-ghost"
              aria-disabled={retained || undefined}
              onClick={retained ? undefined : () => {
                categorical.focusAfterEdit(draft.categoricalTerms.length)
                addCategoricalTerm()
              }}
              disabled={!categoricalKeys.length}
              aria-label="Add categorical bonus"
              title="Add categorical bonus"
            >
              <Plus size={12} aria-hidden="true" />
              <span>Add</span>
            </button>
          </div>
          {preview.draft.categoricalTerms.length ? (
            <div className="space-y-1">
              {preview.draft.categoricalTerms.map((term, index) => (
                <DerivedCategoricalTermRow
                  key={term.rowId}
                  errors={preview.errors}
                  unavailable={!!preview.unavailableReason && !preview.categoricalKeyOptions.some(({ value }) => value === term.key)}
                  index={index}
                  term={term}
                  candidate={{
                    values: preview.categoricalValuesByKey.get(term.key) ?? [],
                    state: term.key
                      ? preview.categoricalTermStates.get(term.key) ?? 'pending'
                      : 'empty',
                  }}
                  fieldOptions={preview.categoricalKeyOptions}
                  requestedKey={draft.categoricalTerms[index]?.key.trim()}
                  retained={retained}
                  onFieldChange={(key) => updateCategoricalTerm(index, { key })}
                  onChange={(patch) => updateCategoricalTerm(index, patch)}
                  onRemove={() => removeCategoricalTerm(index)}
                />
              ))}
            </div>
          ) : null}
        </div>

        <div className="space-y-1" ref={results}>
          <ScoreFormula
            active={active}
            code={formulaCode}
            termCount={preview.draft.numericTerms.length + preview.draft.categoricalTerms.length}
            editing={formulaDirty}
            updating={formulaUpdating}
            invalid={formulaDirty && !!formulaDiagnostics?.errors.length}
            onEdit={(text) => setFormula(!retained && text === preview.generatedFormula ? null : { text })}
            onUpdate={() => applyFormula(formulaCode)}
            onRevert={() => setFormula(null)}
          />

          <div
            className="overflow-auto scrollbar-thin"
            data-derived-score-status
            id="derived-score-status"
            role="status"
            aria-busy={retained || undefined}
            tabIndex={errors.length || feedback || formulaWarning || preview.excluded > 0 ? 0 : -1}
          >
            {formulaWarning && (
              <span className={formulaDiagnostics?.errors.length ? 'block text-danger' : 'block'}>
                {formulaWarning}
              </span>
            )}
            {errors.length ? errors.map(([field, message]) => (
              <span key={field} id={`derived-${field}-error`} className="block text-danger">{message}</span>
            )) : !formulaDirty && (feedback ?? formatDraftPreviewStatus(
              preview.sampleSize,
              presentation.state === 'ready' ? preview.excluded : 0,
              !!preview.submission && !formulaUpdating,
            ))}
          </div>
          <div data-derived-score-preview-histogram>
            <div
              ref={scoreChart}
              tabIndex={-1}
              role="group"
              aria-label="Score distribution"
              data-derived-numeric-histogram-slot="score-preview"
              data-facet-requested-field={previewKey}
              data-facet-presented-field={presentation.key}
              aria-busy={retained || retry?.retrying || undefined}
            >
              <DerivedMetricMiniHistogram
                metricKey={presentation.key}
                label={preview.draft.name.trim() || 'Derived score'}
                histogram={preview.histogram}
                state={presentation.state === 'error' && preview.verifiedScore ? 'ready' : presentation.state}
                errorLabel={preview.distributionFailed && retry ? (
                  <>
                    <span>Chart unavailable</span>
                    <FacetRetryButton retry={retry} target={scoreChart} label="Retry score distribution" />
                  </>
                ) : undefined}
                emptyLabel={errors.length ? 'Complete the score to preview it.' : preview.emptyLabel}
              />
            </div>
          </div>

          <div className="score-actions">
            <button
              type="button"
              className="btn btn-sm"
              data-derived-score-apply
              data-viewer-step
              aria-label="Apply score"
              disabled={!!applyDisabledReason || !!formulaDirty}
              aria-disabled={retained || undefined}
              title={formulaWarning ?? applyDisabledReason ?? 'Apply the formula. An open viewer keeps its current order.'}
              onClick={() => {
                if (!retained && draftBuild.spec) onApplyDerivedMetric(draftBuild.spec)
              }}
            >
              <span>Apply<span className="score-action-object"> score</span></span>
            </button>
            <button
              type="button"
              className={`btn btn-sm${ranked ? '' : ' btn-primary'}`}
              data-derived-score-rank
              data-viewer-step
              data-sorted={ranked || undefined}
              disabled={!!applyDisabledReason || !!preview.rankReason || !!formulaDirty}
              aria-disabled={retained || ranked || undefined}
              aria-label={ranked ? 'Grid sorted by score, highest first' : undefined}
              title={formulaWarning ?? applyDisabledReason ?? preview.rankReason
                ?? (ranked ? 'Grid sorted by score, highest first' : 'Sort by this score, highest first')}
              onClick={() => {
                if (!retained && !ranked && draftBuild.spec) onRankByDerivedMetric(draftBuild.spec)
              }}
            >
              <span className={ranked ? 'invisible' : undefined}>Sort by score</span>
              {ranked && <span><Check size={14} aria-hidden />Sorted</span>}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              data-derived-score-clear
              disabled={!derivedMetric.spec}
              aria-label="Clear score"
              title="Remove the score and any filters on it"
              onClick={() => {
                nameRef.current?.focus()
                onApplyDerivedMetric(null)
              }}
            >
              Clear
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

function fieldValidation(errors: Record<string, string>, field: string, unavailable = false) {
  if (unavailable) return { 'aria-invalid': true, 'aria-describedby': 'derived-score-status' }
  return errors[field] ? { 'aria-invalid': true, 'aria-describedby': `derived-${field}-error` } : undefined
}

function DerivedTermSlot({
  kind, index, requestedKey, presentedKey, retained, children,
}: {
  kind: 'numeric' | 'categorical'
  index: number
  requestedKey?: string
  presentedKey: string
  retained: boolean
  children: React.ReactNode
}) {
  const group = useRef<HTMLDivElement>(null)
  const focused = useRef<HTMLElement | null>(null)
  const setRow = useCallback((row: HTMLDivElement | null) => {
    if (!row) return
    // Keep Tab at the same place while the previous row is inert. Restore
    // the trigger only if the user has not moved to another control.
    const active = document.activeElement
    if (retained && active instanceof HTMLElement && row.contains(active)) {
      focused.current = active
      group.current?.focus({ preventScroll: true })
    }
    row.toggleAttribute('inert', retained)
    if (!retained && focused.current) {
      if (active === group.current && row.contains(focused.current)) {
        focused.current.focus({ preventScroll: true })
      }
      focused.current = null
    }
  }, [retained])
  return (
    <div
      ref={group}
      className="derived-term"
      role="group"
      aria-label={`${kind === 'numeric' ? 'Numeric term' : 'Categorical bonus'} ${index + 1}`}
      aria-busy={retained || undefined}
      tabIndex={-1}
    >
      <div
        data-derived-numeric-term-slot={kind === 'numeric' ? index : undefined}
        data-derived-categorical-term-slot={kind === 'categorical' ? index : undefined}
        data-facet-requested-field={requestedKey}
        data-facet-presented-field={presentedKey}
        aria-busy={retained || undefined}
        aria-disabled={retained || undefined}
        ref={setRow}
      >
        {children}
      </div>
    </div>
  )
}

function valueControlPlaceholder(state: FacetFieldState): string {
  if (state === 'pending') return 'Loading values…'
  if (state === 'error' || state === 'empty') return 'Enter a value'
  return 'Value'
}

type DerivedHistogram = {
  histogram: Histogram | null
  state: FacetFieldState
  emptyLabel?: string
}

function resolveCategoricalTermState({
  key,
  values,
  facets,
  facetsState,
  facetFieldStates,
  populationItemsComplete,
}: {
  key: string
  values: readonly string[]
  facets: BrowseFacetsPayload | null
  facetsState: FacetQueryState
  facetFieldStates?: FacetFieldQueryStates
  populationItemsComplete: boolean
}): FacetFieldState {
  const hasFacet = Object.prototype.hasOwnProperty.call(facets?.categoricals ?? {}, key)
  return resolveFacetFieldState({
    facetDataState: !hasFacet ? 'absent' : values.length > 0 ? 'ready' : 'empty',
    localDataState: hasFacet || !populationItemsComplete
      ? 'absent'
      : values.length > 0
        ? 'ready'
        : 'empty',
    queryState: facetFieldQueryState(
      facetFieldStates,
      'categoricals',
      key,
      facetsState,
    ),
  })
}

export function resolveScorePreviewState({
  histogram,
  populationItemsComplete,
  projectionFailed,
  requiredStates,
}: {
  histogram: Histogram | null
  populationItemsComplete: boolean
  projectionFailed?: boolean
  requiredStates: readonly FacetFieldState[]
}): FacetFieldState {
  if (populationItemsComplete) return histogram ? 'ready' : 'empty'
  if (requiredStates.length === 0) return 'empty'
  if (requiredStates.includes('pending')) return 'pending'
  // Source distributions can load independently of the rows needed to
  // evaluate a draft score. An incomplete sample is not an empty score.
  if (projectionFailed || requiredStates.includes('error')) return 'error'
  return histogram ? 'ready' : 'empty'
}

function DerivedCategoricalTermRow({
  index,
  errors,
  unavailable,
  term,
  candidate,
  fieldOptions,
  requestedKey,
  retained,
  onFieldChange,
  onChange,
  onRemove,
}: {
  index: number
  errors: Record<string, string>
  unavailable: boolean
  term: DerivedMetricCategoricalDraftTerm
  candidate: { values: string[]; state: FacetFieldState }
  fieldOptions: DropdownOption[]
  requestedKey?: string
  retained: boolean
  onFieldChange: (key: string) => void
  onChange: (patch: Partial<DerivedMetricCategoricalDraftTerm>) => void
  onRemove: () => void
}): JSX.Element {
  const presentedKey = term.key.trim() || 'Unselected field'
  const valueHost = useRef<HTMLDivElement>(null)
  const weight = useRef<HTMLInputElement>(null)
  const hintId = React.useId()
  const suggestion = candidate.state === 'ready' && !unavailable
    ? suggestCategoricalCase(term.value, candidate.values)
    : undefined
  function showPathEnd() {
    const input = valueHost.current?.querySelector('input')
    if (input && document.activeElement !== input && /[\\/]/.test(input.value)) {
      input.scrollLeft = input.scrollWidth
    }
  }
  usePrepaintEffect(showPathEnd, [term.value])
  return (
    <DerivedTermSlot
      kind="categorical"
      index={index}
      requestedKey={requestedKey}
      presentedKey={presentedKey}
      retained={retained}
    >
      <div className="derived-term-fields">
        <div>
          <span className="ui-label">Field</span>
          <div data-derived-categorical-key={index}>
            <Dropdown
              value={term.key}
              onChange={onFieldChange}
              options={fieldOptions}
              {...fieldValidation(errors, `categorical-${index}-key`, unavailable)}
              aria-label={`Categorical field ${index + 1}`}
              title={term.key || 'Field'}
              triggerClassName="w-full min-w-0 justify-between"
              width="trigger"
              searchable="auto"
              searchPlaceholder="Search fields..."
              emptyMessage="No matching fields"
            />
          </div>
        </div>
        <div>
          <span className="ui-label bonus-value-label" aria-live="polite">
            Value
            {suggestion && (
              <button
                type="button"
                id={hintId}
                className="bonus-case-suggestion truncate"
                title={`Values are case-sensitive. Use “${suggestion}”`}
                onClick={() => {
                  onChange({ value: suggestion })
                  weight.current?.focus({ preventScroll: true })
                }}
              >
                Use “{suggestion}”<span className="sr-only"> for case-sensitive bonus {index + 1}</span>
              </button>
            )}
          </span>
          <div
            ref={valueHost}
            onBlur={showPathEnd}
            data-derived-categorical-value={index}
            data-facet-state={candidate.state}
            data-facet-requested-field={requestedKey}
            data-facet-presented-field={presentedKey}
          >
            <Dropdown
              value={term.value}
              onChange={(nextValue) => onChange({ value: nextValue })}
              options={candidate.values.map((value) => ({
                value,
                label: value,
                keywords: [value],
              }))}
              aria-describedby={suggestion ? hintId : undefined}
              {...fieldValidation(errors, `categorical-${index}-value`)}
              aria-label={`Categorical value ${index + 1}`}
              title={candidate.state === 'pending'
                ? 'Loading known values…'
                : term.value || 'Value'}
              placeholder={valueControlPlaceholder(candidate.state)}
              triggerClassName="w-full min-w-0"
              panelClassName="min-w-[12rem]"
              width="trigger"
              editable
              emptyMessage={candidate.state === 'error'
                ? 'Couldn’t load values. Enter a value.'
                : 'Enter a value.'}
            />
          </div>
        </div>
        <label>
          <span className="ui-label">Bonus</span>
          <input
            ref={weight}
            className="ui-input ui-number w-full"
            value={term.weight}
            {...fieldValidation(errors, `categorical-${index}-weight`)}
            aria-label={`Categorical weight ${index + 1}`}
            data-derived-categorical-weight={index}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => onChange({ weight: event.currentTarget.value })}
          />
        </label>
        <button
          type="button"
          className="btn btn-xs btn-ghost h-8 w-8 px-0"
          aria-label={`Remove categorical bonus ${index + 1}`}
          title="Remove categorical bonus"
          onClick={onRemove}
        >
          <Trash2 size={12} aria-hidden="true" />
        </button>
      </div>
    </DerivedTermSlot>
  )
}

function DerivedNumericTermRow({
  index,
  errors,
  unavailable,
  term,
  candidate,
  metricOptions,
  metricDisplayNames,
  requestedKey,
  retained,
  onChange,
  onRemove,
}: {
  index: number
  errors: Record<string, string>
  unavailable: boolean
  term: DerivedMetricNumericDraftTerm
  candidate: DerivedHistogram
  metricOptions: DropdownOption[]
  metricDisplayNames?: MetricDisplayNames | null
  requestedKey?: string
  retained: boolean
  onChange: (patch: Partial<DerivedMetricNumericDraftTerm>) => void
  onRemove: () => void
}): JSX.Element {
  const presentedKey = term.key.trim() || 'Unselected metric'
  return (
    <DerivedTermSlot
      kind="numeric"
      index={index}
      requestedKey={requestedKey}
      presentedKey={presentedKey}
      retained={retained}
    >
      <div className="derived-term-fields">
        <div>
          <span className="ui-label">Metric</span>
          <div data-derived-numeric-key={index}>
            <Dropdown
              value={term.key}
              onChange={(nextKey) => onChange({ key: nextKey })}
              options={metricOptions}
              {...fieldValidation(errors, `numeric-${index}-key`, unavailable)}
              aria-label={`Numeric metric ${index + 1}`}
              title={term.key
                ? getMetricDisplayName(term.key, metricDisplayNames)
                : 'Metric'}
              triggerClassName="w-full min-w-0 justify-between"
              width="trigger"
              searchable="auto"
              searchPlaceholder="Search metrics..."
              emptyMessage="No matching metrics"
            />
          </div>
        </div>
        <label>
          <span className="ui-label">Weight</span>
          <input
            className="ui-input ui-number w-full"
            value={term.weight}
            {...fieldValidation(errors, `numeric-${index}-weight`)}
            aria-label={`Numeric weight ${index + 1}`}
            data-derived-numeric-weight={index}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => onChange({ weight: event.currentTarget.value })}
          />
        </label>
        <div data-derived-numeric-missing={index}>
          <Dropdown
            value={term.missing}
            onChange={(nextValue) => onChange({
              missing: nextValue === 'zero' ? 'zero' : 'invalid',
            })}
            options={MISSING_VALUE_OPTIONS}
            {...fieldValidation(errors, `numeric-${index}-missing`)}
            aria-label={`Missing values for term ${index + 1}`}
            title={term.missing === 'zero'
              ? 'This term adds zero when the value is missing.'
              : 'Images without this value receive no score.'}
            triggerClassName="w-full justify-between"
            width="trigger"
          />
        </div>
        <div className="term-actions">
          <button
            type="button"
            className={`btn btn-xs h-8 px-2 ${term.zNormalize ? 'btn-active' : 'btn-ghost'}`}
            aria-label={`Z-normalize numeric term ${index + 1}`}
            aria-pressed={term.zNormalize}
            title="Z-normalize this metric"
            data-derived-numeric-znormalize={index}
            onClick={() => onChange({ zNormalize: !term.zNormalize })}
          >
            <Sigma size={12} aria-hidden="true" />
            <span>Z</span>
          </button>
          <button
            type="button"
            className="btn btn-xs btn-ghost h-8 w-8 px-0"
            aria-label={`Remove numeric term ${index + 1}`}
            title="Remove numeric term"
            onClick={onRemove}
          >
            <Trash2 size={12} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div
        className="mt-1"
        data-derived-numeric-histogram-slot={index}
        data-facet-requested-field={requestedKey}
        data-facet-presented-field={presentedKey}
        aria-busy={retained || undefined}
      >
        <DerivedMetricMiniHistogram
          metricKey={presentedKey}
          histogram={candidate.histogram}
          state={candidate.state}
          emptyLabel={candidate.emptyLabel}
        />
      </div>
    </DerivedTermSlot>
  )
}

function buildNumericTermHistograms({
  facets,
  facetsState,
  facetFieldStates,
  items,
  metricKeys,
  availableMetricKeys,
  populationItemsComplete,
}: {
  facets: BrowseFacetsPayload | null
  facetsState: FacetQueryState
  facetFieldStates?: FacetFieldQueryStates
  items: BrowseItemPayload[]
  metricKeys: readonly string[]
  availableMetricKeys: readonly string[]
  populationItemsComplete: boolean
}): Map<string, DerivedHistogram> {
  const histograms = new Map<string, DerivedHistogram>()
  if (!metricKeys.length) return histograms

  const localValues = populationItemsComplete
    ? collectMetricValuesByKey(items, metricKeys)
    : new Map<string, number[]>()
  const noMatches = facets ? facets.total_items === 0 : populationItemsComplete && !items.length
  for (const key of metricKeys) {
    const available = availableMetricKeys.includes(key)
    const hasFacet = Object.prototype.hasOwnProperty.call(facets?.metrics ?? {}, key)
    const facetHistogram = metricHistogramFromFacet(facets?.metrics[key]?.histogram)
    const localHistogram = populationItemsComplete
      ? computeHistogramFromValues(getMetricValues(localValues, key), 32)
      : null
    const state = resolveFacetFieldState({
      facetDataState: !hasFacet ? 'absent' : facetHistogram ? 'ready' : 'empty',
      localDataState: !populationItemsComplete ? 'absent' : localHistogram ? 'ready' : 'empty',
      // Fields missing from the current schema have no per-field request.
      // They settle with the schema, including after history navigation.
      queryState: available
        ? facetFieldQueryState(facetFieldStates, 'metrics', key, facetsState)
        : facetsState,
    })
    histograms.set(key, {
      histogram: hasFacet ? facetHistogram : localHistogram,
      state,
      emptyLabel: !available ? 'Metric unavailable' : noMatches ? 'No matching images' : undefined,
    })
  }
  return histograms
}

function formatFormulaDiagnostics(diagnostics: DerivedMetricFormulaDiagnostics | null): string | null {
  if (!diagnostics) return null
  const missing = [...diagnostics.missingMetricKeys, ...diagnostics.missingCategoricalKeys]
  if (missing.length) return `Unknown ${missing.length === 1 ? 'field' : 'fields'} ${missing.map(key => `“${key}”`).join(', ')}.`
  return diagnostics.errors[0] ?? null
}

function loadedPreviewLabel(size: number): string {
  return `Preview of ${size.toLocaleString()} loaded ${size === 1 ? 'image' : 'images'}`
}

function formatDraftPreviewStatus(sampleSize: number | null, excluded: number, updated: boolean): string {
  const scope = sampleSize ? loadedPreviewLabel(sampleSize) : 'Score preview'
  if (!excluded) return updated ? `Terms updated.\n${scope}` : scope
  const unit = sampleSize != null && updated ? 'in preview' : excluded === 1 ? 'image' : 'images'
  return `${updated ? 'Terms updated.' : scope}\n${excluded.toLocaleString()} unscored ${unit}`
}

function formatActiveDerivedMetricStatus(
  derivedMetric: DerivedMetricEvaluation, sampleSize: number | null, matchingCount?: number,
): string | null {
  if (derivedMetric.status === 'none') return null
  if (derivedMetric.status === 'invalid') {
    return derivedMetric.invalidReasons[0] ?? 'Saved score definition is invalid.'
  }
  if (derivedMetric.status === 'unavailable') {
    const missing = [
      ...derivedMetric.missingMetricKeys,
      ...derivedMetric.missingCategoricalKeys,
    ].sort()
    return `Unavailable inputs: ${missing.join(', ') || 'unknown inputs'}.`
  }
  const population = derivedMetric.scorePopulationCount ?? derivedMetric.totalItems
  if (population == null) return 'Score applied.'
  const { validCount, invalidCount } = derivedMetric
  const images = `${population.toLocaleString()} ${population === 1 ? 'image' : 'images'}`
  const coverage = invalidCount
    ? `Scored ${validCount.toLocaleString()} of ${population.toLocaleString()}.`
    : `Scored ${images}.`
  if (matchingCount != null) {
    if (matchingCount === validCount) return invalidCount || population === 1 ? coverage : `Scored all ${images}.`
    return `${coverage}\n${matchingCount.toLocaleString()} matching ${matchingCount === 1 ? 'score' : 'scores'}`
  }
  if (sampleSize && population !== sampleSize && validCount) {
    return `${coverage}\n${loadedPreviewLabel(sampleSize)}`
  }
  return coverage
}
