import { describe, expect, it } from 'vitest'
import { makeDerivedMetricSpec, makeItem } from '../../lib/__tests__/fixtures'
import type { BrowseItemPayload, ViewState } from '../../lib/types'
import type { DerivedMetricEvaluation } from '../../features/metrics/model/derivedMetric'
import { withoutRatings } from '../../features/browse/model/filters'
import {
  applyDerivedMetricToViewState,
  buildDerivedMetricWarning,
  buildStarCounts,
  evaluateSimilarityView,
  sortUnavailableReason,
  getDerivedMetricRankDisabledReason,
  getUnavailableMetricFilterKeys,
  hasMetricSortValues,
  rankByDerivedMetricInViewState,
  resolveCategoricalKeys,
  resolveDerivedMetricTotalItems,
  resolveMetricDisplayNames,
  resolveMetricKeys,
  resolvePanelMetricKeys,
  resolveSelectedMetricKey,
} from '../model/appShellSelectors'

function makeDerivedMetricEvaluation(
  overrides: Partial<DerivedMetricEvaluation> = {},
): DerivedMetricEvaluation {
  return {
    items: [],
    metricKeys: ['q1', '@derived/rubric_1'],
    categoricalKeys: [],
    metricDisplayNames: { '@derived/rubric_1': 'Rubric score' },
    spec: null,
    definitionIdentity: null,
    key: '@derived/rubric_1',
    name: 'Rubric score',
    status: 'valid',
    validCount: 2,
    invalidCount: 0,
    invalidReasons: [],
    missingMetricKeys: [],
    missingCategoricalKeys: [],
    loadedCount: 2,
    totalItems: 2,
    partialLoadWarning: false,
    ...overrides,
  }
}

function similarityItems(count: number, fields: Record<number, Partial<BrowseItemPayload>>) {
  return Array.from({ length: count }, (_, i) => makeItem('/item-' + i + '.jpg', fields[i]))
}

describe('appShellSelectors', () => {
  const key = '@derived/rubric_1'
  const byScore = { kind: 'metric', key, dir: 'desc' } as const

  it('normalizes over matching raw similarity rows before score cutoffs and rating alternatives', () => {
    const rows = [
      makeItem('/0', { metrics: { detail: 0, color: 1 }, star: 3 }),
      makeItem('/1', { metrics: { detail: 1, color: 1 }, star: 5 }),
      makeItem('/2', { metrics: { detail: 100, color: 2 }, star: 3 }),
    ]
    const spec = makeDerivedMetricSpec({
      numericTerms: [{ key: 'detail', weight: 1, missing: 'invalid', zNormalize: true }],
    })
    const filters = { and: [
      { metricRange: { key, min: 0 } },
      { starsIn: { values: [3] } },
      { metricRange: { key: 'color', max: 1 } },
    ] }
    const full = evaluateSimilarityView(rows, { and: [] }, spec).derivedMetric
    expect(evaluateSimilarityView(rows, filters, spec, full).derivedMetric.scorePopulationCount).toBe(1)
    const result = evaluateSimilarityView(rows, withoutRatings(filters), spec, full)
    expect(result.derivedMetric.items.map(item => item.metrics?.[key])).toEqual([-1, 1])
    expect(result.items.map(item => item.path)).toEqual(['/1'])
    expect(buildStarCounts(result.items)['5']).toBe(1)
    expect(rows.every(item => !item.metrics?.[key])).toBe(true)
  })

  it('preserves similarity rank, including an applied score missing from every source match', () => {
    const rows = [
      makeItem('/z'),
      makeItem('/x', { metrics: { q1: 0 } }),
      makeItem('/a', { metrics: { q1: null } }),
    ]
    const filters = { and: [{ metricMissing: { key } }, { metricMissing: { key: 'q1' } }] }
    const spec = makeDerivedMetricSpec()
    const result = evaluateSimilarityView(rows, filters, spec)
    expect(result.items.map(item => item.path)).toEqual(['/z', '/a'])
    expect(result.derivedMetric).toMatchObject({ status: 'valid', validCount: 0, invalidCount: 2 })
    expect(getUnavailableMetricFilterKeys(filters, result.derivedMetric, ['q1'])).toEqual([])
    expect(buildDerivedMetricWarning({ kind: 'metric', key, dir: 'asc' }, filters, result.derivedMetric)).toBeNull()
    const zero = makeDerivedMetricSpec({ numericTerms: [{ ...spec.numericTerms[0], missing: 'zero' }] })
    expect(evaluateSimilarityView(rows, filters, zero).items).toEqual([])
    for (const unavailable of [null, { ...spec, id: 'old' }, { ...spec, numericTerms: [] }]) {
      expect(evaluateSimilarityView(rows, filters, unavailable).items).toEqual([])
    }
    const absent = evaluateSimilarityView([rows[0]], filters, spec)
    expect(absent.items).toEqual([])
    expect(getUnavailableMetricFilterKeys(filters, absent.derivedMetric, [])).toEqual([key, 'q1'])
  })

  it.each([
    { scores: [null, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY], sortable: false },
    { scores: [null, Number.NaN, 0.42], sortable: true },
  ])('checks for a finite sort value among $scores', ({ scores, sortable }) => {
    const items = scores.map((score, i) => makeItem('/item-' + i + '.jpg', { metrics: { score } }))
    expect(hasMetricSortValues(items, null)).toBe(false)
    expect(hasMetricSortValues(items, 'other')).toBe(false)
    expect(hasMetricSortValues(items, 'score')).toBe(sortable)
  })

  it('counts the ratings currently presented, including unrated images', () => {
    const items = [
      makeItem('/a.jpg', { star: 2 }),
      makeItem('/b.jpg', { star: null }),
      makeItem('/c.jpg', { star: 5 }),
    ]

    const counts = buildStarCounts(items)

    expect(counts).toEqual({
      '0': 1,
      '1': 0,
      '2': 1,
      '3': 0,
      '4': 0,
      '5': 1,
    })
  })

  it('uses folder payload metric keys for normal browse and search mode', () => {
    const items = [
      makeItem('/a.jpg', { metrics: { score: 1 } }),
      makeItem('/b.jpg'),
    ]

    expect(resolveMetricKeys(['quality_score', 'score'], false, items)).toEqual([
      'quality_score',
      'score',
    ])
  })

  it('derives sorted metric keys from similarity items only when similarity mode is active', () => {
    const items = similarityItems(40, {
      0: { metrics: { score: 1 } },
      1: { metrics: { quality: 2 } },
    })

    expect(resolveMetricKeys(['folder_only'], true, items)).toEqual(['quality', 'score'])
  })

  it('does not expose reserved derived keys from raw source metric keys', () => {
    const items = [
      makeItem('/a.jpg', { metrics: { '@derived/raw': 1, score: 2 } }),
    ]

    expect(resolveMetricKeys(['@derived/raw', 'score'], false, [])).toEqual(['score'])
    expect(resolveMetricKeys([], true, items)).toEqual(['score'])
  })

  it('offers sparse fields found only on the final similarity result, including derived score inputs', () => {
    const items = similarityItems(260, {
      0: { metrics: { score: 1 }, categoricals: { group: 'a' } },
      259: { metrics: { q_late: 2 }, categoricals: { late_group: 'b' } },
    })

    expect(resolveMetricKeys([], true, items)).toEqual(['q_late', 'score'])
    expect(resolveCategoricalKeys([], true, items)).toEqual(['group', 'late_group'])
  })

  it('qualifies only colliding scores without renaming the saved formula or the raw column', () => {
    const projection = { metric_keys: [key], categorical_keys: [] }
    const score = makeDerivedMetricEvaluation({
      name: 'Confidence',
      metricDisplayNames: { [key]: 'Confidence' },
      spec: makeDerivedMetricSpec({ name: 'Confidence' }),
    })
    expect(resolveMetricDisplayNames(score, projection)).toBe(score.metricDisplayNames)
    expect(resolveMetricDisplayNames(score, { ...projection, metric_keys: ['confidence', key] }))
      .toEqual({ [key]: 'Derived Confidence' })
    expect(resolveMetricDisplayNames({ ...score, categoricalKeys: ['confidence'] }, projection))
      .toEqual({ [key]: 'Derived Confidence' })
    expect(resolveMetricDisplayNames({ ...score, metricKeys: ['confidence', 'Derived Confidence', key] }, projection))
      .toEqual({ [key]: 'Derived Confidence (2)' })
    expect(resolveMetricDisplayNames({ ...score, name: 'Star rating' }, projection))
      .toEqual({ [key]: 'Derived Star rating' })
    expect(score.spec?.name).toBe('Confidence')
    expect(score.metricDisplayNames).toEqual({ [key]: 'Confidence' })
  })

  it('preserves a linked score while its fields load, with no unavailable warning for that score', () => {
    const score = makeDerivedMetricEvaluation({
      name: 'q1', spec: makeDerivedMetricSpec({ name: 'q1' }),
      metricKeys: [], metricDisplayNames: { [key]: 'q1' }, validCount: 0, status: 'none',
    })
    const view: ViewState = { filters: { and: [] }, sort: { kind: 'builtin', key: 'added', dir: 'desc' } }
    const filters = { and: [{ metricRange: { key, min: 1 } }, { metricRange: { key: '@derived/stale', min: 2 } }] }
    expect(resolveMetricDisplayNames(score, { metric_keys: [], categorical_keys: [] }))
      .toEqual({ [key]: 'Derived q1' })
    expect(resolvePanelMetricKeys(score, view)).toEqual([])
    expect(resolvePanelMetricKeys(score, { ...view, selectedMetric: key })).toEqual([key])
    expect(resolvePanelMetricKeys(score, { ...view, filters: { and: [{ metricMissing: { key } }] } })).toEqual([key])
    expect(resolvePanelMetricKeys(score, { ...view, sort: { kind: 'metric', key, dir: 'desc' } })).toEqual([key])
    expect(resolvePanelMetricKeys({ ...score, metricKeys: ['q1'] }, { ...view, filters })).toEqual(['q1', key])
    expect(getUnavailableMetricFilterKeys(filters, score)).toEqual(['@derived/stale'])
    expect(getUnavailableMetricFilterKeys(filters, { ...score, status: 'unavailable' }))
      .toEqual([key, '@derived/stale'])
    expect(score.metricKeys).toEqual([])
  })

  it('opens the sorted distribution without displacing a selected or filtered metric', () => {
    const sort = { kind: 'metric', key: 'quality_score', dir: 'desc' } as const
    const fields = ['alignment', 'noise', 'quality_score']
    expect(resolveSelectedMetricKey(undefined, fields, null, sort)).toBe('quality_score')
    expect(resolveSelectedMetricKey('noise', fields, null, sort)).toBe('noise')
    expect(resolveSelectedMetricKey(undefined, ['alignment'], null, sort)).toBe('alignment')
  })

  it('keeps selected derived metrics when the active definition owns the key', () => {
    expect(resolveSelectedMetricKey(key, ['score', key], key)).toBe(key)
    expect(resolveSelectedMetricKey(key, ['score'], key)).toBe(key)
    expect(resolveSelectedMetricKey('missing_score', ['score'])).toBe('score')
    expect(resolveSelectedMetricKey('@derived/stale', ['score'], key)).toBe('score')
  })

  it.each([0, 2])('flags missing score inputs even with %i candidate images', invalidCount => {
    const filters = { and: [{ metricRange: { key, min: 0, max: 10 } }] }
    const unavailable = makeDerivedMetricEvaluation({
      metricKeys: ['q1'],
      status: 'unavailable',
      validCount: 0,
      invalidCount,
      scorePopulationCount: invalidCount,
      loadedCount: 0,
      totalItems: 0,
      missingMetricKeys: ['q2'],
      missingCategoricalKeys: ['dataset_from'],
    })

    expect(getUnavailableMetricFilterKeys(filters, unavailable)).toEqual(['@derived/rubric_1'])
    expect(buildDerivedMetricWarning(byScore, filters, unavailable))
      .toBe('Derived score inputs unavailable in this view: dataset_from, q2.')
  })

  it('detects stale derived filter keys and clears the warning when inputs return', () => {
    const filters = {
      and: [{ metricRange: { key: '@derived/stale', min: 0, max: 10 } }],
    }
    expect(buildDerivedMetricWarning(
      { kind: 'builtin', key: 'added', dir: 'desc' },
      filters,
      makeDerivedMetricEvaluation(),
    )).toBe('Saved derived score is unavailable in this view.')

    const validFilters = { and: [{ metricRange: { key, min: 0, max: 10 } }] }
    expect(buildDerivedMetricWarning(byScore, validFilters, makeDerivedMetricEvaluation())).toBeNull()
  })

  it.each([
    { validCount: 0, invalidCount: 0, unavailable: false },
    { validCount: 0, invalidCount: 1, unavailable: true },
    { validCount: 3, invalidCount: 1, unavailable: false },
  ])('agrees on score availability for $validCount valid and $invalidCount unscored images', ({
    validCount, invalidCount, unavailable,
  }) => {
    const filters = { and: [{ starsIn: { values: [1] } }, { metricRange: { key, min: 0.6 } }] }
    const score = makeDerivedMetricEvaluation({
      validCount, invalidCount, scorePopulationCount: validCount + invalidCount,
      loadedCount: 0, totalItems: 0,
    })
    const warning = unavailable ? 'Derived score has no valid values in this view.' : null
    expect(getUnavailableMetricFilterKeys(filters, score)).toEqual(unavailable ? [key] : [])
    expect(buildDerivedMetricWarning({ kind: 'builtin', key: 'added', dir: 'desc' }, filters, score)).toBe(warning)
    expect(buildDerivedMetricWarning(byScore, { and: [] }, score)).toBe(warning)
  })

  it('warns when an active derived sort ranks only a loaded window', () => {
    const partial = makeDerivedMetricEvaluation({ loadedCount: 25, totalItems: 100, partialLoadWarning: true })
    expect(buildDerivedMetricWarning(byScore, { and: [] }, partial))
      .toBe('Derived score ranks only the 25 loaded items out of 100.')
  })

  it('checks every field in an order without replacing it while the schema arrives', () => {
    const score = makeDerivedMetricSpec()
    const sharpness = { kind: 'metric', key: 'sharpness', dir: 'asc' } as const
    const sort: ViewState['sort'] = { kind: 'builtin', key: 'rating', dir: 'desc', thenBy: [byScore, sharpness] }
    // A single score can reach the server even when it is not available in the field list.
    expect(sortUnavailableReason(byScore, score, [])).toBeNull()
    expect(sortUnavailableReason(sort, score, undefined)).toBeNull()
    expect(sortUnavailableReason(sort, score, ['sharpness'])).toBeNull()
    expect(sortUnavailableReason(sort, score, [])).toMatch(/field/)
    expect(sortUnavailableReason(sort, null, ['sharpness'])).toMatch(/score/)
    expect(sortUnavailableReason(sort, { ...score, id: 'other' }, ['sharpness'])).toMatch(/score/)
    expect(sortUnavailableReason(sharpness, score, undefined)).toBeNull()
    expect(sortUnavailableReason(sharpness, score, ['sharpness'])).toBeNull()
    expect(sortUnavailableReason(sharpness, score, [])).toMatch(/field/)
    expect(sortUnavailableReason(byScore, null, ['sharpness'])).toMatch(/score/)
    expect(sortUnavailableReason(byScore, { ...score, id: 'other' }, [])).toMatch(/score/)
    expect(resolveSelectedMetricKey(undefined, ['other', 'sharpness'], null, sort)).toBe('sharpness')
    expect(resolvePanelMetricKeys(makeDerivedMetricEvaluation({
      status: 'none', spec: score, key, metricKeys: ['sharpness'],
    }), { sort, filters: { and: [] } })).toContain(key)
    expect(buildDerivedMetricWarning(sort, { and: [] }, makeDerivedMetricEvaluation({
      status: 'unavailable', spec: score, key, missingMetricKeys: ['q1'],
    }))).toContain('q1')

    const view = { sort, filters: { and: [] }, derivedMetric: score }
    expect(applyDerivedMetricToViewState(view, null).sort).toEqual({ ...sort, thenBy: [sharpness] })
    expect(applyDerivedMetricToViewState(view, score).sort).toEqual(sort)
  })

  it('reports mode-level disabled reasons for derived ranking', () => {
    expect(getDerivedMetricRankDisabledReason(true)).toBe('Ranking disabled in similarity mode.')
    expect(getDerivedMetricRankDisabledReason(false)).toBeNull()
  })

  it('applies and clears derived metrics without losing unrelated view state', () => {
    const viewState: ViewState = {
      filters: {
        and: [
          { nameContains: { value: 'cat' } },
          { metricRange: { key: '@derived/rubric_1', min: 0, max: 10 } },
          { metricMissing: { key: '@derived/old' } },
          { metricMissing: { key: 'partial' } },
          { metricRange: { key: 'q1', min: 0, max: 10 } },
        ],
      },
      sort: { kind: 'metric', key: '@derived/rubric_1', dir: 'asc' },
      selectedMetric: '@derived/rubric_1',
      derivedMetric: makeDerivedMetricSpec(),
    }

    const cleared = applyDerivedMetricToViewState(viewState, null)
    expect(cleared).toEqual({
      filters: {
        and: [
          { nameContains: { value: 'cat' } },
          { metricMissing: { key: 'partial' } },
          { metricRange: { key: 'q1', min: 0, max: 10 } },
        ],
      },
      sort: { kind: 'builtin', key: 'added', dir: 'asc' },
      derivedMetric: null,
    })

    const applied = applyDerivedMetricToViewState(
      { ...viewState, sort: { kind: 'metric', key: 'q1', dir: 'desc' }, selectedMetric: 'q1' },
      makeDerivedMetricSpec({ name: 'Renamed score' }),
    )
    expect(applied.sort).toEqual({ kind: 'metric', key: 'q1', dir: 'desc' })
    expect(applied.selectedMetric).toBe('q1')
    expect(applied.derivedMetric).toMatchObject({ name: 'Renamed score' })
  })

  it('ranks by a derived metric through the stable key', () => {
    const spec = makeDerivedMetricSpec()
    const ranked = rankByDerivedMetricInViewState({
      filters: { and: [] },
      sort: { kind: 'builtin', key: 'added', dir: 'asc' },
    }, spec)

    expect(ranked.derivedMetric).toBe(spec)
    expect(ranked.selectedMetric).toBe('@derived/rubric_1')
    expect(ranked.sort).toEqual({ kind: 'metric', key: '@derived/rubric_1', dir: 'desc' })
  })

  it('uses loaded counts for search and similarity derived-score partial metadata', () => {
    expect(resolveDerivedMetricTotalItems(false, false, 5000, 40000)).toBe(40000)
    expect(resolveDerivedMetricTotalItems(true, false, 2, 40000)).toBe(2)
    expect(resolveDerivedMetricTotalItems(false, true, 10, 40000)).toBe(10)
    expect(resolveDerivedMetricTotalItems(false, false, 3, null)).toBe(3)
  })

  it('resolves categorical keys from folder payload or similarity items', () => {
    const items = [
      makeItem('/a.jpg', { categoricals: { l0r_viewpoint_family: 'frontal' } }),
      makeItem('/b.jpg', { categoricals: { l0r_focus_mechanism: 'face_or_gaze' } }),
    ]

    expect(resolveCategoricalKeys(['folder_only'], false, items)).toEqual(['folder_only'])
    expect(resolveCategoricalKeys(['folder_only'], true, items)).toEqual([
      'l0r_focus_mechanism',
      'l0r_viewpoint_family',
    ])
  })
})
