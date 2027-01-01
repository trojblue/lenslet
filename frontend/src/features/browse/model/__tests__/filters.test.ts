import { describe, it, expect } from 'vitest'
import {
  applyFilterAst,
  getMetricMissingFilter,
  getMetricRangeFilter,
  getStarsInFilter,
  getStarsNotInFilter,
  normalizeFilterAst,
  setNotesContainsFilter,
  setNotesNotContainsFilter,
  setDateRangeFilter,
  setHeightCompareFilter,
  setCategoricalInFilter,
  setMetricRangeFilter,
  setNameContainsFilter,
  setNameNotContainsFilter,
  setStarsInFilter,
  setStarsNotInFilter,
  toggleRating,
  withoutRatings,
  setUrlContainsFilter,
  setWidthCompareFilter,
} from '../filters'
import { makeItem } from '../../../../lib/__tests__/fixtures'
import type { BrowseItemPayload } from '../../../../lib/types'

const baseItem = (overrides: Partial<BrowseItemPayload>) => makeItem('a', {
  width: 0,
  height: 0,
  size: 0,
  notes: null,
  url: null,
  ...overrides,
})

describe('filter AST', () => {
  it('edits missing and finite bounds as one field without changing other predicates', () => {
    const base = setMetricRangeFilter(setStarsInFilter({ and: [] }, [3]), 'other', { max: 0 })
    const bounded = setMetricRangeFilter(base, 'score', { min: 0 })
    const missing = setMetricRangeFilter(bounded, 'score', 'missing')
    expect(missing.and).toEqual([{ metricMissing: { key: 'score' } }, ...base.and])
    expect(getMetricMissingFilter(missing, 'score')).toBe(true)
    expect(getMetricRangeFilter(missing, 'score')).toBeNull()
    expect(setMetricRangeFilter(missing, 'score', { min: 0 })).toEqual(bounded)
    expect(setMetricRangeFilter(missing, 'score', null)).toEqual(base)
  })

  it('distinguishes absent and nonfinite values from zero and unknown fields', () => {
    const items = [0, null, NaN, Infinity, -Infinity, 1].map(score => baseItem({ metrics: { score } }))
    items.push(baseItem({}))
    const missing = (key: string) => setMetricRangeFilter({ and: [] }, key, 'missing')
    expect(applyFilterAst(items, missing('score'))).toEqual([...items.slice(1, 5), items[6]])
    expect(applyFilterAst(items, missing('removed'))).toEqual([])
    expect(applyFilterAst(items, missing('constructor'))).toEqual([])
    expect(applyFilterAst(items, missing('empty'), ['empty'])).toEqual(items)
  })

  it('accepts only a single named field for a missing predicate', () => {
    const invalid = [null, 3, 'x', {}, { key: ' ' }, { key: true }, { key: 'score', min: 0 }]
    const and = [...invalid, { key: ' score ' }].map(metricMissing => ({ metricMissing }))
    expect(normalizeFilterAst({ and })).toEqual({ and: [{ metricMissing: { key: 'score' } }] })
  })

  it('moves a rating between include and exclude while preserving other criteria', () => {
    const base = setNameContainsFilter({ and: [] }, 'lake')
    const excluded = toggleRating(base, 'exclude', 4)
    const included = toggleRating(excluded, 'include', 4)
    expect(included).toEqual(setStarsInFilter(base, [4]))
    expect(toggleRating(included, 'exclude', 4)).toEqual(excluded)
    expect(toggleRating(included, 'include', 4)).toEqual(base)
    expect(withoutRatings(toggleRating(included, 'exclude', 0))).toEqual(base)
  })

  it('filters by star ratings', () => {
    const items = [
      baseItem({ path: 'a', star: 5 }),
      baseItem({ path: 'b', star: 3 }),
      baseItem({ path: 'c', star: 0 }),
    ]
    const filters = setStarsInFilter({ and: [] }, [5])
    const result = applyFilterAst(items, filters)
    expect(result.map((i) => i.path)).toEqual(['a'])
  })

  it('edits the effective rating selections from a shared view with repeated conditions', () => {
    const filters = { and: [
      { starsIn: { values: [1, 2] } }, { starsIn: { values: [2, 3] } },
      { starsNotIn: { values: [1, 5] } }, { starsNotIn: { values: [5, 0] } },
    ] }
    expect(getStarsInFilter(filters)).toEqual([2])
    expect(getStarsNotInFilter(filters)).toEqual([1, 5, 0])
    const changed = toggleRating(filters, 'include', 3)
    expect(getStarsInFilter(changed)).toEqual([2, 3])
    expect(getStarsNotInFilter(changed)).toEqual([1, 5, 0])

    const disjoint = { and: [{ starsIn: { values: [3] } }, { starsIn: { values: [5] } }] }
    expect(getStarsInFilter(disjoint)).toEqual([])
    const excluded = toggleRating(disjoint, 'exclude', 4)
    expect(applyFilterAst([baseItem({ star: 5 })], excluded)).toEqual([])
    expect(getStarsInFilter(toggleRating(excluded, 'include', 1))).toEqual([1])
  })

  it('filters by excluded stars', () => {
    const items = [
      baseItem({ path: 'a', star: 5 }),
      baseItem({ path: 'b', star: 2 }),
      baseItem({ path: 'c', star: 0 }),
    ]
    const filters = setStarsNotInFilter({ and: [] }, [2, 0])
    const result = applyFilterAst(items, filters)
    expect(result.map((i) => i.path)).toEqual(['a'])
  })

  it('drops retired stars clauses at ingress', () => {
    expect(normalizeFilterAst({ and: [{ stars: [5, 0] }] })).toEqual({ and: [] })
  })

  it('filters by metric range and treats non-finite metric values as missing', () => {
    const items = [
      baseItem({ path: 'a', metrics: { score: 0.9 } }),
      baseItem({ path: 'b', metrics: { score: 0.4 } }),
      baseItem({ path: 'c', metrics: { score: null } }),
      baseItem({ path: 'd', metrics: { score: Number.NaN } }),
      baseItem({ path: 'e', metrics: { score: Number.POSITIVE_INFINITY } }),
      baseItem({ path: 'f', metrics: { score: Number.NEGATIVE_INFINITY } }),
    ]
    const filters = setMetricRangeFilter({ and: [] }, 'score', { min: 0.5, max: 1.0 })
    const result = applyFilterAst(items, filters)
    expect(result.map((i) => i.path)).toEqual(['a'])
  })

  it('drops metric range filters with non-finite bounds', () => {
    expect(setMetricRangeFilter({ and: [] }, 'score', { min: 0, max: Number.POSITIVE_INFINITY })).toEqual({ and: [] })
    expect(setMetricRangeFilter({ and: [] }, 'score', { min: Number.NaN, max: 1 })).toEqual({ and: [] })
  })

  it('keeps an inclusive one-sided filter when a new folder contains lower values', () => {
    const items = [0.24012, 0.24909, 0.3, 0.3001, null].map(score => baseItem({ metrics: { score } }))
    const filters = setMetricRangeFilter({ and: [] }, 'score', { max: 0.3 })
    expect(filters.and).toStrictEqual([{ metricRange: { key: 'score', max: 0.3 } }])
    expect(applyFilterAst(items, filters)).toEqual(items.slice(0, 3))
    const above = setMetricRangeFilter(filters, 'score', { min: 0.3 })
    expect(above.and).toStrictEqual([{ metricRange: { key: 'score', min: 0.3 } }])
    expect(applyFilterAst(items, above)).toEqual(items.slice(2, 4))
    expect(setMetricRangeFilter(above, 'score', null)).toEqual({ and: [] })
  })

  it('rejects invalid endpoints instead of interpreting them as open or zero', () => {
    const bad = [{}, { min: 2, max: 1 }, { min: null, max: 3 }, { min: 1, max: '' },
      { min: '1', max: 3 }, { min: false }, { max: NaN }, { min: 0, max: Infinity }]
    const and = bad.map(bounds => ({ metricRange: { key: 'score', ...bounds } }))
    expect(normalizeFilterAst({ and })).toEqual({ and: [] })
  })

  it('filters by categorical membership', () => {
    const items = [
      baseItem({ path: 'a', categoricals: { l0r_viewpoint_family: 'frontal' } }),
      baseItem({ path: 'b', categoricals: { l0r_viewpoint_family: 'profile' } }),
      baseItem({ path: 'c', categoricals: { l0r_focus_mechanism: 'face_or_gaze' } }),
    ]
    const filters = setCategoricalInFilter({ and: [] }, 'l0r_viewpoint_family', ['frontal'])
    const result = applyFilterAst(items, filters)
    expect(result.map((i) => i.path)).toEqual(['a'])
  })

  it('filters by the visible filename, excluding source names and parent folders', () => {
    const items = [
      baseItem({ path: '/set/Draft-shot.png', name: 'a.png' }),
      baseItem({ path: '/draft/final-shot.png', name: 'draft.png' }),
      baseItem({ path: '/set/draft-v1.png', name: 'c.png' }),
    ]
    let filters = setNameContainsFilter({ and: [] }, 'draft')
    filters = setNameNotContainsFilter(filters, 'v1')
    const result = applyFilterAst(items, filters)
    expect(result.map((i) => i.path)).toEqual(['/set/Draft-shot.png'])
  })

  it('filters by comments contains and not contains', () => {
    const items = [
      baseItem({ path: 'a', notes: 'Hero shot' }),
      baseItem({ path: 'b', notes: 'needs crop' }),
      baseItem({ path: 'c', notes: null }),
    ]
    let filters = setNotesContainsFilter({ and: [] }, 'hero')
    const containsResult = applyFilterAst(items, filters)
    expect(containsResult.map((i) => i.path)).toEqual(['a'])

    filters = setNotesNotContainsFilter({ and: [] }, 'hero')
    const notContainsResult = applyFilterAst(items, filters)
    expect(notContainsResult.map((i) => i.path)).toEqual(['b'])
  })

  it('filters by url contains', () => {
    const items = [
      baseItem({ path: 'a', url: 's3://bucket/hero.png' }),
      baseItem({ path: 'b', url: 'https://example.com/other.png' }),
      baseItem({ path: 'c', url: null }),
    ]
    const filters = setUrlContainsFilter({ and: [] }, 's3://bucket')
    const result = applyFilterAst(items, filters)
    expect(result.map((i) => i.path)).toEqual(['a'])
  })

  it('filters by date range', () => {
    const items = [
      baseItem({ path: 'a', added_at: '2024-02-01T00:00:00Z' }),
      baseItem({ path: 'b', added_at: '2023-12-15T12:00:00Z' }),
      baseItem({ path: 'c', added_at: null }),
    ]
    const filters = setDateRangeFilter({ and: [] }, { from: '2024-01-01', to: '2024-06-30' })
    const result = applyFilterAst(items, filters)
    expect(result.map((i) => i.path)).toEqual(['a'])
  })

  it('filters by width and height comparisons', () => {
    const items = [
      baseItem({ path: 'a', width: 2048, height: 1024 }),
      baseItem({ path: 'b', width: 1024, height: 2048 }),
      baseItem({ path: 'c', width: 0, height: 0 }),
    ]
    let filters = setWidthCompareFilter({ and: [] }, { op: '>=', value: 2000 })
    filters = setHeightCompareFilter(filters, { op: '<', value: 1500 })
    const result = applyFilterAst(items, filters)
    expect(result.map((i) => i.path)).toEqual(['a'])
  })
})
