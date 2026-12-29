import { describe, expect, it } from 'vitest'
import type { BrowseItemPayload, DerivedMetricSpec } from '../../../../lib/types'
import {
  derivedMetricKey,
  evaluateBackendDerivedMetric,
  evaluateDerivedMetric,
  normalizeDerivedMetricSpec,
  normalizeViewState,
  withAppliedScore,
} from '../derivedMetric'

it('keeps the applied score with its own photo and leaves raw details intact', () => {
  const key = derivedMetricKey('review')
  const details = makeItem('/current', { metrics: { quality: 0.91 } })
  const row = makeItem('/current', { metrics: { [key]: 0, quality: 0.7 } })
  expect(withAppliedScore(details, row, key).metrics).toEqual({ quality: 0.91, [key]: 0 })
  expect(withAppliedScore(details, row, derivedMetricKey('other'))).toBe(details)
  const unscored = makeItem('/current', { metrics: { [key]: null } })
  expect(withAppliedScore(details, unscored, key).metrics).toEqual({ quality: 0.91, [key]: null })
  expect(withAppliedScore(details, { ...row, path: '/old' }, key)).toBe(details)
  expect(details.metrics).toEqual({ quality: 0.91 })
})

function makeSpec(overrides: Partial<DerivedMetricSpec> = {}): DerivedMetricSpec {
  return {
    version: 1,
    id: 'rubric_1',
    name: 'Rubric score',
    intercept: 1,
    numericTerms: [
      { key: 'q1', weight: 0.5, missing: 'zero', zNormalize: false },
      { key: 'q2', weight: 2, missing: 'invalid', zNormalize: false },
    ],
    categoricalTerms: [
      { key: 'dataset_from', value: 'gt', weight: 5 },
    ],
    ...overrides,
  }
}

function makeItem(
  path: string,
  options: {
    metrics?: BrowseItemPayload['metrics']
    categoricals?: BrowseItemPayload['categoricals']
  } = {},
): BrowseItemPayload {
  return {
    path,
    name: path.split('/').pop() ?? path,
    mime: 'image/jpeg',
    width: 10,
    height: 10,
    size: 1,
    has_thumbnail: true,
    has_metadata: true,
    metrics: options.metrics,
    categoricals: options.categoricals,
  }
}

describe('derived metric normalization', () => {
  it('normalizes a v1 spec and generates a stable opaque key from the id', () => {
    const normalized = normalizeViewState({
      filters: { and: [] },
      sort: { kind: 'metric', key: ' @derived/rubric_1 ', dir: 'desc' },
      selectedMetric: ' @derived/rubric_1 ',
      derivedMetric: makeSpec({ name: '  New score  ' }),
    })

    expect(normalized.derivedMetric?.name).toBe('New score')
    expect(normalized.sort).toEqual({ kind: 'metric', key: '@derived/rubric_1', dir: 'desc' })
    expect(normalized.selectedMetric).toBe('@derived/rubric_1')
    expect(derivedMetricKey(normalizeDerivedMetricSpec(normalized.derivedMetric)!)).toBe('@derived/rubric_1')
    expect(derivedMetricKey(makeSpec({ name: 'Renamed score' }))).toBe('@derived/rubric_1')
  })

  it('rejects unsupported numeric missing policies', () => {
    const raw = makeSpec({
      numericTerms: [
        { key: 'q1', weight: 1, missing: 'zero', zNormalize: false },
      ],
    }) as unknown as { numericTerms: Array<Record<string, unknown>> }
    raw.numericTerms[0].missing = 'omit'

    expect(normalizeDerivedMetricSpec(raw)).toBeNull()
  })

  it('rejects non-finite weights and intercepts', () => {
    expect(normalizeDerivedMetricSpec(makeSpec({ intercept: Number.NaN }))).toBeNull()
    expect(normalizeDerivedMetricSpec(makeSpec({
      numericTerms: [{ key: 'q1', weight: Number.POSITIVE_INFINITY, missing: 'zero', zNormalize: false }],
    }))).toBeNull()
    expect(normalizeDerivedMetricSpec(makeSpec({
      categoricalTerms: [{ key: 'dataset_from', value: 'gt', weight: Number.NEGATIVE_INFINITY }],
    }))).toBeNull()
  })

  it('rejects derived metric keys as numeric or categorical inputs', () => {
    expect(normalizeDerivedMetricSpec(makeSpec({
      numericTerms: [{ key: '@derived/other', weight: 1, missing: 'zero', zNormalize: false }],
    }))).toBeNull()
    expect(normalizeDerivedMetricSpec(makeSpec({
      categoricalTerms: [{ key: '@derived/other', value: 'gt', weight: 1 }],
    }))).toBeNull()
  })

  it('retains malformed saved definitions in normalized view state', () => {
    const invalidSpec = {
      version: 1,
      id: 'rubric_1',
      name: 'Saved score',
      intercept: null,
      numericTerms: [],
      categoricalTerms: [],
    }

    const normalized = normalizeViewState({
      filters: { and: [] },
      sort: { kind: 'metric', key: '@derived/rubric_1', dir: 'desc' },
      selectedMetric: '@derived/rubric_1',
      derivedMetric: invalidSpec,
    })

    expect(normalized.derivedMetric).toEqual(invalidSpec)
  })
})

describe('derived metric evaluation', () => {
  it('computes weighted numeric terms and categorical exact-match bonuses', () => {
    const items = [
      makeItem('/a.jpg', {
        metrics: { q1: 2, q2: 3 },
        categoricals: { dataset_from: 'gt' },
      }),
      makeItem('/b.jpg', {
        metrics: { q1: null, q2: 1 },
        categoricals: { dataset_from: 'train' },
      }),
    ]

    const result = evaluateDerivedMetric({
      items,
      metricKeys: ['q1', 'q2'],
      categoricalKeys: ['dataset_from'],
      spec: makeSpec(),
      totalItems: 2,
    })

    expect(result.status).toBe('valid')
    expect(result.key).toBe('@derived/rubric_1')
    expect(result.metricKeys).toEqual(['q1', 'q2', '@derived/rubric_1'])
    expect(result.metricDisplayNames).toEqual({ '@derived/rubric_1': 'Rubric score' })
    expect(result.validCount).toBe(2)
    expect(result.invalidCount).toBe(0)
    expect(result.items.map((item) => item.metrics?.['@derived/rubric_1'])).toEqual([13, 3])
    expect(items[0].metrics).toEqual({ q1: 2, q2: 3 })
    expect(result.items[0]).not.toBe(items[0])
    expect(result.items[0].metrics).not.toBe(items[0].metrics)
  })

  it('treats missing categorical keys as unavailable and absent item values as no bonus', () => {
    const items = [
      makeItem('/a.jpg', { metrics: { q1: 2, q2: 3 } }),
    ]
    const unavailable = evaluateDerivedMetric({
      items,
      metricKeys: ['q1', 'q2'],
      categoricalKeys: [],
      spec: makeSpec(),
    })

    expect(unavailable.status).toBe('unavailable')
    expect(unavailable.missingCategoricalKeys).toEqual(['dataset_from'])
    expect(unavailable.items).toBe(items)

    const available = evaluateDerivedMetric({
      items,
      metricKeys: ['q1', 'q2'],
      categoricalKeys: ['dataset_from'],
      spec: makeSpec(),
    })

    expect(available.status).toBe('valid')
    expect(available.items[0].metrics?.['@derived/rubric_1']).toBe(8)
  })

  it('reports all-invalid loaded scores while still exposing the derived key', () => {
    const items = [
      makeItem('/a.jpg', { metrics: { q1: null } }),
      makeItem('/b.jpg', { metrics: {} }),
    ]
    const result = evaluateDerivedMetric({
      items,
      metricKeys: ['q1'],
      categoricalKeys: [],
      spec: makeSpec({
        numericTerms: [{ key: 'q1', weight: 1, missing: 'invalid', zNormalize: false }],
        categoricalTerms: [],
      }),
    })

    expect(result.status).toBe('valid')
    expect(result.metricKeys).toEqual(['q1', '@derived/rubric_1'])
    expect(result.validCount).toBe(0)
    expect(result.invalidCount).toBe(2)
    expect(result.items).toBe(items)
  })

  it('z-normalizes numeric terms from the evaluated item population', () => {
    const items = [
      makeItem('/low.jpg', { metrics: { q1: 0 } }),
      makeItem('/mid.jpg', { metrics: { q1: 10 } }),
      makeItem('/high.jpg', { metrics: { q1: 20 } }),
    ]
    const result = evaluateDerivedMetric({
      items,
      metricKeys: ['q1'],
      categoricalKeys: [],
      spec: makeSpec({
        intercept: 0,
        numericTerms: [{ key: 'q1', weight: 1, missing: 'invalid', zNormalize: true }],
        categoricalTerms: [],
      }),
    })

    expect(result.status).toBe('valid')
    expect(result.items[0].metrics?.['@derived/rubric_1']).toBeCloseTo(-Math.sqrt(3 / 2))
    expect(result.items[1].metrics?.['@derived/rubric_1']).toBeCloseTo(0)
    expect(result.items[2].metrics?.['@derived/rubric_1']).toBeCloseTo(Math.sqrt(3 / 2))
  })

  it.each([
    [[1.7323e12, 1.7323e12 + 1, 1.7323e12 + 2], [-Math.sqrt(1.5), 0, Math.sqrt(1.5)]],
    [[1e16, 1e16 + 2], [-1, 1]],
    [[1e16, 30, 31, 32, 33], [2, -0.5, -0.5, -0.5, -0.5]],
    [[0, 1e-313, 2e-313], [-Math.sqrt(1.5), 0, Math.sqrt(1.5)]],
    [[-1e308, 0, 1e308], [-Math.sqrt(1.5), 0, Math.sqrt(1.5)]],
    [[1e308, 1e308, 1e308], [0, 0, 0]],
  ])('normalizes finite values %j and excludes missing inputs', (values, expected) => {
    const items = values.map((value, i) => makeItem(`/${i}.jpg`, { metrics: { q1: value } }))
    const result = evaluateDerivedMetric({
      items: [...items, makeItem('/missing.jpg')],
      metricKeys: ['q1'],
      categoricalKeys: [],
      spec: makeSpec({
        intercept: 0,
        numericTerms: [{ key: 'q1', weight: 1, missing: 'invalid', zNormalize: true }],
        categoricalTerms: [],
      }),
    })
    expect(result.validCount).toBe(values.length)
    expect(result.invalidCount).toBe(1)
    const scores = result.items.map((item) => item.metrics?.['@derived/rubric_1'] ?? NaN)
    expected.forEach((score, index) => {
      expect(scores[index]).toBeCloseTo(score, 10)
      if (index && values[index] > values[index - 1]) {
        expect(scores[index]).toBeGreaterThan(scores[index - 1])
      }
    })
  })

  it('surfaces missing metric inputs and loaded-window warning metadata', () => {
    const items = [makeItem('/a.jpg', { metrics: { q1: 1 } })]
    const result = evaluateDerivedMetric({
      items,
      metricKeys: ['q1'],
      categoricalKeys: ['dataset_from'],
      spec: makeSpec(),
      loadedCount: 1,
      totalItems: 5,
    })

    expect(result.status).toBe('unavailable')
    expect(result.missingMetricKeys).toEqual(['q2'])
    expect(result.loadedCount).toBe(1)
    expect(result.totalItems).toBe(5)
    expect(result.partialLoadWarning).toBe(true)
  })

  it('revalidates the same saved spec when metric and categorical inputs return', () => {
    const items = [makeItem('/a.jpg', {
      metrics: { q1: 1, q2: 2 },
      categoricals: { dataset_from: 'gt' },
    })]
    const spec = makeSpec()

    const unavailable = evaluateDerivedMetric({
      items,
      metricKeys: ['q1'],
      categoricalKeys: ['dataset_from'],
      spec,
    })
    const available = evaluateDerivedMetric({
      items,
      metricKeys: ['q1', 'q2'],
      categoricalKeys: ['dataset_from'],
      spec,
    })

    expect(unavailable.status).toBe('unavailable')
    expect(unavailable.missingMetricKeys).toEqual(['q2'])
    expect(available.status).toBe('valid')
    expect(available.items[0].metrics?.['@derived/rubric_1']).toBe(10.5)
  })

  it('distinguishes malformed saved specs from an absent derived metric', () => {
    const items = [makeItem('/a.jpg', { metrics: { q1: 1 } })]
    const invalidSpec = {
      version: 1,
      id: 'rubric_1',
      name: 'Saved score',
      intercept: Number.NaN,
      numericTerms: [],
      categoricalTerms: [],
    }
    const result = evaluateDerivedMetric({
      items,
      metricKeys: ['q1'],
      categoricalKeys: [],
      spec: invalidSpec,
    })

    expect(result.status).toBe('invalid')
    expect(result.key).toBe('@derived/rubric_1')
    expect(result.name).toBe('Saved score')
    expect(result.invalidReasons).toEqual(['Invalid derived metric definition.'])
    expect(result.metricDisplayNames).toEqual({ '@derived/rubric_1': 'Saved score' })
    expect(result.items).toBe(items)
  })

  it('strips reserved raw derived metric keys from source metrics', () => {
    const items = [
      makeItem('/a.jpg', { metrics: { '@derived/raw': 10 } }),
    ]
    const result = evaluateDerivedMetric({
      items,
      metricKeys: ['@derived/raw'],
      categoricalKeys: [],
      spec: null,
    })

    expect(result.status).toBe('none')
    expect(result.metricKeys).toEqual([])
    expect(result.items).not.toBe(items)
    expect(result.items[0].metrics).toBeUndefined()
    expect(items[0].metrics).toEqual({ '@derived/raw': 10 })
  })

  it('uses backend-derived metric status and item scores for normal browse', () => {
    const items = [
      makeItem('/a.jpg', { metrics: { q1: 1, '@derived/rubric_1': 4 } }),
      makeItem('/b.jpg', { metrics: { q1: 2, '@derived/rubric_1': 6 } }),
    ]

    const result = evaluateBackendDerivedMetric({
      items,
      metricKeys: ['q1', '@derived/raw'],
      categoricalKeys: [],
      spec: makeSpec({
        numericTerms: [{ key: 'q1', weight: 1, missing: 'invalid', zNormalize: true }],
        categoricalTerms: [],
      }),
      backendStatus: {
        key: '@derived/rubric_1',
        display_name: 'Backend rubric',
        status: 'applied',
        score_scope: 'query_filtered',
        score_population_count: 50,
        valid_count: 47,
        invalid_count: 3,
        missing_numeric_inputs: [],
        unavailable_categorical_inputs: [],
        z_stats: { q1: { mean: 10, std: 2, count: 47 } },
      },
      loadedCount: 2,
      totalItems: 50,
    })

    expect(result.status).toBe('valid')
    expect(result.validCount).toBe(47)
    expect(result.invalidCount).toBe(3)
    expect(result.partialLoadWarning).toBe(false)
    expect(result.scoreScope).toBe('query_filtered')
    expect(result.scorePopulationCount).toBe(50)
    expect(result.metricKeys).toEqual(['q1', '@derived/rubric_1'])
    expect(result.metricDisplayNames).toEqual({ '@derived/rubric_1': 'Backend rubric' })
    expect(result.items.map((item) => item.metrics?.['@derived/rubric_1'])).toEqual([4, 6])
    expect(result.items).toBe(items)
  })

  it('preserves a pending backend-derived key without synthesizing browse scores', () => {
    const items = [
      makeItem('/a.jpg', { metrics: { q1: 1 } }),
    ]

    const result = evaluateBackendDerivedMetric({
      items,
      metricKeys: ['q1'],
      categoricalKeys: [],
      spec: makeSpec({
        numericTerms: [{ key: 'q1', weight: 1, missing: 'invalid', zNormalize: false }],
        categoricalTerms: [],
      }),
      backendStatus: null,
      loadedCount: 1,
      totalItems: 50,
    })

    expect(result.status).toBe('none')
    expect(result.key).toBe('@derived/rubric_1')
    expect(result.metricKeys).toEqual(['q1'])
    expect(result.metricDisplayNames).toEqual({ '@derived/rubric_1': 'Rubric score' })
    expect(result.scoreScope).toBe('none')
    expect(result.items[0].metrics?.['@derived/rubric_1']).toBeUndefined()
  })

  it('preserves invalid saved definitions while backend status is absent', () => {
    const result = evaluateBackendDerivedMetric({
      items: [makeItem('/a.jpg', { metrics: { q1: 1 } })],
      metricKeys: ['q1'],
      categoricalKeys: [],
      spec: {
        version: 1,
        id: 'broken_score',
        name: 'Broken score',
        intercept: Number.NaN,
        numericTerms: [],
        categoricalTerms: [],
      },
      backendStatus: null,
    })

    expect(result.status).toBe('invalid')
    expect(result.key).toBe('@derived/broken_score')
    expect(result.name).toBe('Broken score')
    expect(result.invalidReasons).toEqual(['Invalid derived metric definition.'])
  })
})
