import type {
  BrowseFacetFields,
  BrowseItemPayload,
  DerivedMetricCategoricalTerm,
  DerivedMetricNumericMissingPolicy,
  DerivedMetricNumericTerm,
  DerivedMetricSpec,
} from '../../../lib/types'
import { DERIVED_METRIC_PREFIX, isDerivedMetricKey } from '../../../lib/metrics'
import {
  evaluateDerivedMetric,
  type DerivedMetricEvaluation,
} from './derivedMetric'

export type DerivedMetricNumericDraftTerm = {
  key: string
  weight: string
  missing: DerivedMetricNumericMissingPolicy
  zNormalize: boolean
}

export type DerivedMetricCategoricalDraftTerm = {
  key: string
  value: string
  weight: string
}

export type DerivedMetricDraft = {
  id: string
  name: string
  intercept: string
  numericTerms: DerivedMetricNumericDraftTerm[]
  categoricalTerms: DerivedMetricCategoricalDraftTerm[]
}

export type DerivedMetricDraftBuild = {
  spec: DerivedMetricSpec | null
  errors: Record<string, string>
}

export type DerivedMetricDraftRankState = {
  disabledReason: string | null
  evaluation: DerivedMetricEvaluation | null
}

export type DerivedMetricFormulaDiagnostics = {
  errors: string[]
  missingMetricKeys: string[]
  missingCategoricalKeys: string[]
}

export type DerivedMetricFormulaApplyResult = {
  draft: DerivedMetricDraft
  diagnostics: DerivedMetricFormulaDiagnostics
  applied: boolean
}

const DEFAULT_DERIVED_METRIC_ID = 'score_v1'
const DEFAULT_DERIVED_METRIC_NAME = 'new_score'
const DEFAULT_WEIGHT = '1'
const SIMPLE_FORMULA_TOKEN_RE = /^[A-Za-z0-9_./:]+$/

export function derivedMetricDraftResetToken(
  evaluation: DerivedMetricEvaluation,
  metricKeys: readonly string[],
  categoricalKeys: readonly string[],
): string {
  const definition = evaluation.spec
    ? {
      kind: 'valid',
      version: evaluation.spec.version,
      id: evaluation.spec.id,
      name: evaluation.spec.name,
      intercept: evaluation.spec.intercept,
      numericTerms: evaluation.spec.numericTerms.map((term) => ({
        key: term.key,
        weight: term.weight,
        missing: term.missing,
        zNormalize: term.zNormalize,
      })),
      categoricalTerms: evaluation.spec.categoricalTerms.map((term) => ({
        key: term.key,
        value: term.value,
        weight: term.weight,
      })),
    }
    : evaluation.definitionIdentity == null
      ? null
      : { kind: 'invalid', identity: evaluation.definitionIdentity }
  return JSON.stringify({
    definition,
    metricKeys: Array.from(new Set(metricKeys)).sort(),
    categoricalKeys: Array.from(new Set(categoricalKeys)).sort(),
  })
}

export function derivedMetricEditorResetToken(
  evaluation: DerivedMetricEvaluation,
  hardResetKey: string,
): string {
  return JSON.stringify([
    hardResetKey,
    derivedMetricDraftResetToken(evaluation, [], []),
  ])
}

export function createDerivedMetricDraft(
  spec: DerivedMetricSpec | null,
  metricKeys: readonly string[],
): DerivedMetricDraft {
  if (spec) {
    return {
      id: spec.id,
      name: spec.name,
      intercept: String(spec.intercept),
      numericTerms: spec.numericTerms.map((term) => ({
        key: term.key,
        weight: String(term.weight),
        missing: term.missing,
        zNormalize: term.zNormalize,
      })),
      categoricalTerms: spec.categoricalTerms.map((term) => ({
        key: term.key,
        value: term.value,
        weight: String(term.weight),
      })),
    }
  }

  return {
    id: DEFAULT_DERIVED_METRIC_ID,
    name: DEFAULT_DERIVED_METRIC_NAME,
    intercept: '0',
    numericTerms: metricKeys.length ? [createNumericDraftTerm(metricKeys)] : [],
    categoricalTerms: [],
  }
}

// Defaults follow menu order. Repetition is valid, e.g. a raw and a normalized term.
function preferUnused(options: readonly string[], used: string[]): string {
  const selected = new Set(used)
  return options.find(option => !selected.has(option)) ?? options[0] ?? ''
}

export function createNumericDraftTerm(
  metricKeys: readonly string[],
  terms: readonly DerivedMetricNumericDraftTerm[] = [],
): DerivedMetricNumericDraftTerm {
  return {
    key: preferUnused(metricKeys, terms.map(term => term.key)),
    weight: DEFAULT_WEIGHT,
    missing: 'invalid',
    zNormalize: false,
  }
}

export function createCategoricalDraftTerm(
  categoricalKeys: readonly string[],
  categoricalValuesByKey: ReadonlyMap<string, readonly string[]>,
  terms: readonly DerivedMetricCategoricalDraftTerm[] = [],
): DerivedMetricCategoricalDraftTerm {
  const key = preferUnused(categoricalKeys, terms.map(term => term.key))
  return {
    key,
    value: suggestBonusValue(key, categoricalValuesByKey, terms),
    weight: DEFAULT_WEIGHT,
  }
}

export function suggestBonusValue(
  key: string,
  valuesByKey: ReadonlyMap<string, readonly string[]>,
  terms: readonly DerivedMetricCategoricalDraftTerm[],
): string {
  const used = terms.filter(term => term.key === key).map(term => term.value.trim())
  return preferUnused(valuesByKey.get(key) ?? [], used)
}

export function derivedFacetFieldsFromDraft(draft: DerivedMetricDraft): BrowseFacetFields {
  return {
    metric_keys: uniqueDraftFieldKeys(draft.numericTerms),
    categorical_keys: uniqueDraftFieldKeys(draft.categoricalTerms),
  }
}

function uniqueDraftFieldKeys(terms: readonly { key: string }[]): string[] {
  return Array.from(new Set(
    terms.map((term) => term.key.trim()).filter(Boolean),
  )).sort()
}

export function buildDerivedMetricSpecFromDraft(draft: DerivedMetricDraft): DerivedMetricDraftBuild {
  const errors: Record<string, string> = {}
  const id = normalizeDerivedId(draft.id)
  const name = draft.name.trim() || DEFAULT_DERIVED_METRIC_NAME
  const intercept = parseFiniteDraftNumber(draft.intercept)

  if (!id) errors.id = 'Score ID is invalid.'
  if (intercept == null) errors.intercept = 'Enter a number for the intercept.'

  const numericTerms: DerivedMetricNumericTerm[] = []
  draft.numericTerms.forEach((term, index) => {
    const key = term.key.trim()
    const weight = parseFiniteDraftNumber(term.weight)
    if (!key || isDerivedMetricKey(key)) {
      errors[`numeric-${index}-key`] = `Choose a metric for term ${index + 1}.`
    }
    if (weight == null) errors[`numeric-${index}-weight`] = `Enter a number for weight ${index + 1}.`
    if (term.missing !== 'zero' && term.missing !== 'invalid') {
      errors[`numeric-${index}-missing`] = `Choose how to handle missing values for term ${index + 1}.`
    }
    if (key && !isDerivedMetricKey(key) && weight != null && (term.missing === 'zero' || term.missing === 'invalid')) {
      numericTerms.push({ key, weight, missing: term.missing, zNormalize: term.zNormalize })
    }
  })

  const categoricalTerms: DerivedMetricCategoricalTerm[] = []
  draft.categoricalTerms.forEach((term, index) => {
    const key = term.key.trim()
    const value = term.value.trim()
    const weight = parseFiniteDraftNumber(term.weight)
    if (!key || isDerivedMetricKey(key)) {
      errors[`categorical-${index}-key`] = `Choose a field for bonus ${index + 1}.`
    }
    if (!value) errors[`categorical-${index}-value`] = `Enter a value for bonus ${index + 1}.`
    if (weight == null) errors[`categorical-${index}-weight`] = `Enter a number for bonus ${index + 1}.`
    if (key && !isDerivedMetricKey(key) && value && weight != null) {
      categoricalTerms.push({ key, value, weight })
    }
  })

  if (!draft.numericTerms.length && !draft.categoricalTerms.length) {
    errors.terms = 'Add a numeric term or a categorical bonus.'
  }

  if (Object.keys(errors).length || !id || intercept == null) return { spec: null, errors }
  return {
    spec: {
      version: 1,
      id,
      name,
      intercept,
      numericTerms,
      categoricalTerms,
    },
    errors,
  }
}

export function buildDerivedMetricFormulaCode(draft: DerivedMetricDraft): string {
  const name = formatFormulaToken(draft.name.trim() || DEFAULT_DERIVED_METRIC_NAME)
  const parts = [draft.intercept.trim() || '0']
  const add = (weight: string, suffix: string) => {
    const value = weight.trim()
    const sign = value.startsWith('-') ? '-' : '+'
    const magnitude = value.replace(/^[+-]\s*/, '') || '?'
    parts.push(`${sign} ${magnitude}${suffix}`)
  }
  for (const term of draft.numericTerms) {
    const key = formatFormulaToken(term.key)
    add(term.weight, term.zNormalize ? `*znorm(${key})` : `*${key}`)
  }
  for (const term of draft.categoricalTerms) {
    const key = formatFormulaToken(term.key)
    const value = formatFormulaToken(term.value)
    add(term.weight, ` if ${key} = ${value}`)
  }
  return `${name} = ${parts.join(' ')}`
}

export function applyDerivedMetricFormulaCode(
  formula: string,
  currentDraft: DerivedMetricDraft,
  options: {
    metricKeys: readonly string[]
    categoricalKeys: readonly string[]
  },
): DerivedMetricFormulaApplyResult {
  const diagnostics: DerivedMetricFormulaDiagnostics = {
    errors: [],
    missingMetricKeys: [],
    missingCategoricalKeys: [],
  }
  const availableMetrics = new Set(options.metricKeys)
  const availableCategoricals = new Set(options.categoricalKeys)
  const source = formula.trim()
  if (!source) {
    return {
      draft: currentDraft,
      diagnostics: { ...diagnostics, errors: ['Formula is empty.'] },
      applied: false,
    }
  }

  const split = splitFormulaAssignment(source)
  const terms = splitFormulaTerms(split.rhs)
  if (!terms.length) {
    return {
      draft: currentDraft,
      diagnostics: { ...diagnostics, errors: ['Formula has no terms.'] },
      applied: false,
    }
  }

  let intercept = 0
  const numericTerms: DerivedMetricNumericDraftTerm[] = []
  const categoricalTerms: DerivedMetricCategoricalDraftTerm[] = []
  const missingMetricKeys = new Set<string>()
  const missingCategoricalKeys = new Set<string>()
  // Formula code omits missing-value handling. Preserve each occurrence, even
  // when the same metric is used twice with different policies.
  const policies = new Map<string, DerivedMetricNumericMissingPolicy[]>()
  for (const term of currentDraft.numericTerms) {
    const key = term.key.trim()
    const values = policies.get(key) ?? []
    values.push(term.missing)
    policies.set(key, values)
  }

  for (const rawTerm of terms) {
    const parsed = parseFormulaTerm(rawTerm)
    if (parsed.kind === 'invalid') {
      diagnostics.errors.push(parsed.error)
      continue
    }
    if (parsed.kind === 'intercept') {
      intercept += parsed.value
      continue
    }
    if (parsed.kind === 'numeric') {
      if (!availableMetrics.has(parsed.key)) {
        missingMetricKeys.add(parsed.key)
        continue
      }
      numericTerms.push({
        key: parsed.key,
        weight: String(parsed.weight),
        missing: policies.get(parsed.key)?.shift() ?? 'invalid',
        zNormalize: parsed.zNormalize,
      })
      continue
    }
    if (!availableCategoricals.has(parsed.key)) {
      missingCategoricalKeys.add(parsed.key)
      continue
    }
    categoricalTerms.push({
      key: parsed.key,
      value: parsed.value,
      weight: String(parsed.weight),
    })
  }

  diagnostics.missingMetricKeys = Array.from(missingMetricKeys).sort()
  diagnostics.missingCategoricalKeys = Array.from(missingCategoricalKeys).sort()
  if (diagnostics.missingMetricKeys.length || diagnostics.missingCategoricalKeys.length) {
    return {
      draft: currentDraft,
      diagnostics: {
        ...diagnostics,
        errors: ['Formula references unavailable inputs.'],
      },
      applied: false,
    }
  }
  if (!Number.isFinite(intercept)) diagnostics.errors.push('The intercept is too large.')
  if (diagnostics.errors.length || (!numericTerms.length && !categoricalTerms.length)) {
    return {
      draft: currentDraft,
      diagnostics: {
        ...diagnostics,
        errors: diagnostics.errors.length ? diagnostics.errors : ['Formula has no usable terms.'],
      },
      applied: false,
    }
  }

  return {
    draft: {
      ...currentDraft,
      name: split.name ?? currentDraft.name,
      intercept: String(intercept),
      numericTerms,
      categoricalTerms,
    },
    diagnostics,
    applied: true,
  }
}

export function evaluateDerivedMetricDraft(
  build: DerivedMetricDraftBuild,
  params: {
    items: BrowseItemPayload[]
    metricKeys: readonly string[]
    categoricalKeys: readonly string[]
    rankDisabledReason?: string | null
  },
): DerivedMetricDraftRankState {
  if (!build.spec) {
    return {
      disabledReason: Object.values(build.errors)[0] ?? 'Score definition is invalid.',
      evaluation: null,
    }
  }

  const evaluation = evaluateDerivedMetric({
    items: params.items,
    metricKeys: params.metricKeys,
    categoricalKeys: params.categoricalKeys,
    spec: build.spec,
    loadedCount: params.items.length,
    totalItems: params.items.length,
  })
  if (params.rankDisabledReason) return { disabledReason: params.rankDisabledReason, evaluation }
  if (evaluation.status === 'unavailable') return { disabledReason: 'Score inputs are unavailable.', evaluation }
  if (evaluation.status === 'invalid') return { disabledReason: evaluation.invalidReasons[0] ?? 'Score definition is invalid.', evaluation }
  if (evaluation.validCount <= 0) return { disabledReason: 'Score has no valid values.', evaluation }
  return { disabledReason: null, evaluation }
}

/** A partial list can suggest a spelling, never invalidate a literal bonus. */
export function suggestCategoricalCase(value: string, known: readonly string[]): string | undefined {
  const typed = value.trim()
  if (!typed || known.includes(typed)) return
  const folded = typed.toLowerCase()
  const matches = known.filter(option => option.toLowerCase() === folded)
  return matches.length === 1 ? matches[0] : undefined
}

export function collectCategoricalValuesByKey(
  items: readonly BrowseItemPayload[],
  categoricalKeys: readonly string[],
): Map<string, string[]> {
  const byKey = new Map<string, Set<string>>()
  for (const key of categoricalKeys) byKey.set(key, new Set())
  for (const item of items) {
    for (const key of categoricalKeys) {
      const value = item.categoricals?.[key]?.trim()
      if (value) byKey.get(key)?.add(value)
    }
  }
  return new Map(
    Array.from(byKey.entries()).map(([key, values]) => [key, Array.from(values).sort()]),
  )
}

type ParsedFormulaTerm =
  | { kind: 'intercept'; value: number }
  | { kind: 'numeric'; key: string; weight: number; zNormalize: boolean }
  | { kind: 'categorical'; key: string; value: string; weight: number }
  | { kind: 'invalid'; error: string }

// Operators and keywords inside [quoted field names] or znorm(...) are
// literal. All passes share the same escape rules as formatFormulaToken.
function* topLevelIndices(source: string): Generator<number> {
  let quoted = false
  let depth = 0
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i]
    if (quoted) {
      if (char === '\\') i += 1
      else if (char === ']') quoted = false
    } else if (char === '[') quoted = true
    else if (char === '(') depth += 1
    else if (char === ')' && depth > 0) depth -= 1
    else if (!depth) yield i
  }
}

function splitFormulaAssignment(source: string): { name: string | null; rhs: string } {
  const index = findTopLevelChar(source, '=')
  if (index < 0) return { name: null, rhs: source }
  const head = source.slice(0, index).trim()
  const name = parseFormulaToken(head)
  if (!name || findTopLevelIf(head) >= 0) return { name: null, rhs: source }
  return { name, rhs: source.slice(index + 1).trim() }
}

function splitFormulaTerms(source: string): string[] {
  const terms: string[] = []
  let start = 0
  for (const index of topLevelIndices(source)) {
    const char = source[index]
    if (index === start || (char !== '+' && char !== '-')) continue
    const term = source.slice(start, index).trim()
    if ((term === '+' && char === '-') || term.endsWith('=')) continue
    if (/^[+-]?\s*(?:\d+(?:\.\d*)?|\.\d+)[eE]$/.test(term)) continue
    terms.push(term)
    start = index
  }
  const tail = source.slice(start).trim()
  if (tail) terms.push(tail)
  return terms
}

function parseFormulaTerm(rawTerm: string): ParsedFormulaTerm {
  const signed = rawTerm.trim().replace(/^\+\s*/, '')
  const sign = signed.startsWith('-') ? -1 : 1
  const term = signed.replace(/^-\s*/, '')
  if (!term || /^[+-]/.test(term)) return { kind: 'invalid', error: 'Enter a term after each sign.' }

  const ifIndex = findTopLevelIf(term)
  if (ifIndex >= 0) return parseCategoricalFormulaTerm(term, ifIndex, sign)
  const starIndex = findTopLevelChar(term, '*')
  if (starIndex < 0) {
    const intercept = parseFiniteDraftNumber(term)
    if (intercept != null) return { kind: 'intercept', value: sign * intercept }
  }

  const weight = starIndex < 0 ? 1 : parseFiniteDraftNumber(term.slice(0, starIndex))
  if (weight == null) return { kind: 'invalid', error: `Check the weight in “${term}”.` }
  const value = parseNumericFormulaValue(term.slice(starIndex + 1))
  if (!value) return { kind: 'invalid', error: `Check the metric in “${term}”.` }
  return { kind: 'numeric', ...value, weight: sign * weight }
}

function parseCategoricalFormulaTerm(term: string, ifIndex: number, sign: number): ParsedFormulaTerm {
  const weight = ifIndex ? parseFiniteDraftNumber(term.slice(0, ifIndex)) : 1
  if (weight == null) return { kind: 'invalid', error: `Check the weight in “${term}”.` }

  const condition = term.slice(ifIndex + 2).trim()
  const equalsIndex = findTopLevelChar(condition, '=')
  if (equalsIndex < 0) return { kind: 'invalid', error: 'Use = between the field and its value.' }
  const key = parseFormulaToken(condition.slice(0, equalsIndex))
  const valueStart = condition[equalsIndex + 1] === '=' ? equalsIndex + 2 : equalsIndex + 1
  const rawValue = condition.slice(valueStart).trim()
  if (rawValue.startsWith('=')) return { kind: 'invalid', error: 'Use = or == between the field and its value.' }
  const value = parseFormulaToken(rawValue)
  if (!key || !value) return { kind: 'invalid', error: 'Enter a field and its value after if.' }
  return { kind: 'categorical', key, value, weight: sign * weight }
}

function parseNumericFormulaValue(rawValue: string): { key: string; zNormalize: boolean } | null {
  const value = rawValue.trim()
  const lower = value.toLowerCase()
  if (lower.startsWith('znorm(') && value.endsWith(')')) {
    const key = parseFormulaToken(value.slice(6, -1))
    return key ? { key, zNormalize: true } : null
  }
  const key = parseFormulaToken(value)
  return key ? { key, zNormalize: false } : null
}

function findTopLevelIf(source: string): number {
  for (const index of topLevelIndices(source)) {
    if (source.slice(index, index + 2).toLowerCase() === 'if'
      && (index === 0 || /\s/.test(source[index - 1]))
      && (index + 2 === source.length || /\s/.test(source[index + 2]))) return index
  }
  return -1
}

function findTopLevelChar(source: string, target: string): number {
  for (const index of topLevelIndices(source)) {
    if (source[index] === target) return index
  }
  return -1
}

function parseFormulaToken(rawValue: string): string | null {
  const value = rawValue.trim()
  if (!value) return null
  if (!value.startsWith('[')) return value
  if (!value.endsWith(']')) return null
  let out = ''
  for (let index = 1; index < value.length - 1; index += 1) {
    const char = value[index]
    if (char === ']') return null
    if (char === '\\') {
      if (index + 1 >= value.length - 1) return null
      out += value[index + 1]
      index += 1
    } else {
      out += char
    }
  }
  const token = out.trim()
  return token || null
}

function formatFormulaToken(value: string): string {
  const token = value.trim()
  if (SIMPLE_FORMULA_TOKEN_RE.test(token) && token.toLowerCase() !== 'if') return token
  return `[${token.replace(/\\/g, '\\\\').replace(/]/g, '\\]')}]`
}

function normalizeDerivedId(value: string): string | null {
  const id = value.trim()
  if (!id || id.startsWith(DERIVED_METRIC_PREFIX)) return null
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(id) ? id : null
}

function parseFiniteDraftNumber(value: string): number | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}
