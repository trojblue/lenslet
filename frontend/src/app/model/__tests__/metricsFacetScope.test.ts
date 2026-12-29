import { describe, expect, it } from 'vitest'
import { metricsPopulationFacetOptions, metricsResultKey, needsFilteredFacets } from '../metricsFacetScope'

describe('metrics population facet scope', () => {
  it('starts counts with a wide interval but lets a text lookup use a complete page', () => {
    const interval = { metricRange: { key: 'quality', min: 0.1, max: 0.9 } }
    const options = { filters: { and: [interval] } }
    expect(needsFilteredFacets(options, 250000, true, null)).toBe(true)
    expect(needsFilteredFacets({ ...options, textQuery: 'sample' }, 250000, true, null)).toBe(false)
    const lookup = { filters: { and: [interval, { nameContains: { value: 'shot_12' } }] } }
    expect(needsFilteredFacets(lookup, 250000, true, null)).toBe(false)
    expect(needsFilteredFacets(lookup, 250000, true, true)).toBe(false)
    expect(needsFilteredFacets(lookup, 250000, true, false)).toBe(true)
    expect(needsFilteredFacets(lookup, 250000, false, true)).toBe(true)
  })

  it('keeps the full folder population independent of active browse filters and search', () => {
    expect(metricsPopulationFacetOptions({
      path: '/shots',
      derivedMetric: null,
      facetFields: { metric_keys: ['score'], categorical_keys: ['source'] },
    })).toEqual({
      path: '/shots',
      recursive: true,
      filters: { and: [] },
      sort: { kind: 'builtin', key: 'added', dir: 'desc' },
      textQuery: '',
      randomSeed: null,
      derivedMetric: null,
      unsupportedToken: null,
      facetFields: { metric_keys: ['score'], categorical_keys: ['source'] },
    })
  })

  it('reuses raw field distributions across formulas but recomputes the score distribution', () => {
    const derivedMetric = {
      version: 1 as const, id: 'score', name: 'Score', intercept: 0,
      numericTerms: [{ key: 'contrast', weight: 2, zNormalize: true, missing: 'invalid' as const }],
      categoricalTerms: [],
    }
    const options = (metric_keys: string[]) => metricsPopulationFacetOptions({
      path: '/shots',
      derivedMetric,
      facetFields: { metric_keys, categorical_keys: ['source'] },
    })
    expect(options(['contrast', 'quality']).derivedMetric).toBeNull()
    expect(options([]).derivedMetric).toBeNull()
    expect(options(['contrast', '@derived/score']).derivedMetric).toEqual(derivedMetric)

    const source = { ...options(['contrast']), derivedMetric }
    const edited = { ...source, derivedMetric: { ...derivedMetric, intercept: 100 } }
    const first = metricsResultKey('gallery', source)
    const next = metricsResultKey('gallery', edited)
    expect(next.score).not.toBe(first.score)
    expect(next.rows).toBe(first.rows)
    expect(metricsResultKey('gallery', { ...source, textQuery: 'other' }).rows).not.toBe(first.rows)
    expect(metricsResultKey('other', source).rows).not.toBe(first.rows)
    for (const condition of [
      { metricRange: { key: '@derived/score', min: 1 } }, { metricMissing: { key: '@derived/score' } },
    ]) {
      const filters = { and: [condition] }
      expect(metricsResultKey('gallery', { ...source, filters }).rows)
        .not.toBe(metricsResultKey('gallery', { ...edited, filters }).rows)
    }
  })

  it('uses the scoring population before any score cutoffs for term charts and bonus choices', () => {
    const scope = {
      path: '/shots', derivedMetric: null,
      facetFields: { metric_keys: ['quality'], categorical_keys: ['keep'] },
    }
    const sources = [
      { metricRange: { key: 'quality', min: 0.25 } },
      { metricMissing: { key: 'partial' } },
      { categoricalIn: { key: 'keep', values: ['Yes'] } },
      { starsIn: { values: [4, 5] } },
    ]
    const score = { metricRange: { key: '@derived/score', min: 0.7 } }
    const terms = metricsPopulationFacetOptions({
      ...scope, scoreInputs: { textQuery: 'run 2', filters: { and: [score, ...sources] } },
    })
    const all = metricsPopulationFacetOptions(scope)
    expect(terms).toEqual({ ...all, filters: { and: sources }, textQuery: 'run 2' })
    expect(metricsPopulationFacetOptions({
      ...scope, scoreInputs: { filters: { and: [{ metricMissing: { key: '@derived/score' } }] } },
    })).toEqual(all)
  })
})
