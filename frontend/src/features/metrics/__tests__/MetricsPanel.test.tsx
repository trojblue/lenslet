import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ComponentProps } from 'react'
import DerivedScorePanel from '../DerivedScorePanel'
import { resolveScorePreviewState } from '../components/DerivedScoreCard'
import MetricsPanel from '../MetricsPanel'
import type { BrowseFacetsPayload, BrowseItemPayload } from '../../../lib/types'
import type { DerivedMetricEvaluation } from '../model/derivedMetric'

const SINGLE_FIELD_DEMAND = {
  metric: { showAll: false, schemaRevision: 0, visibleKeys: [] },
  categorical: {
    showAll: false,
    schemaRevision: 0,
    selectedKey: null,
    visibleKeys: [],
  },
}

function textContent(html: string): string {
  return html.replace(/<[^>]+>/g, '')
}

function makeItem(path: string, metrics?: BrowseItemPayload['metrics']): BrowseItemPayload {
  return {
    path,
    name: path.split('/').pop() ?? path,
    mime: 'image/jpeg',
    width: 100,
    height: 100,
    size: 1,
    has_thumbnail: true,
    has_metadata: true,
    metrics,
  }
}

function makeCategoricalFacets(key: string, values: string[]): BrowseFacetsPayload {
  return {
    version: 1,
    path: '/',
    generated_at: 'test',
    total_items: values.length,
    metric_keys: [],
    categorical_keys: [key],
    metrics: {},
    categoricals: {
      [key]: {
        values: values.map((value) => ({ value, population_count: 1 })),
      },
    },
    dependency_manifest: {
      fields: [],
      metric_keys: [],
      categorical_keys: [key],
      unknown: false,
    },
  }
}

function makeScanPoisonItems(): BrowseItemPayload[] {
  return new Proxy(
    [{
      ...makeItem('/poison.jpg', { q1: 1 }),
      categoricals: { group: 'poison' },
    }],
    {
      get(target, property, receiver) {
        if (property === Symbol.iterator) throw new Error('unexpected scan of item rows')
        return Reflect.get(target, property, receiver)
      },
    },
  )
}

function makeDerivedMetricEvaluation(
  overrides: Partial<DerivedMetricEvaluation> = {},
): DerivedMetricEvaluation {
  return {
    items: [],
    metricKeys: [],
    categoricalKeys: [],
    metricDisplayNames: {},
    spec: null,
    definitionIdentity: null,
    key: null,
    name: null,
    status: 'none',
    validCount: 0,
    invalidCount: 0,
    invalidReasons: [],
    missingMetricKeys: [],
    missingCategoricalKeys: [],
    loadedCount: 0,
    totalItems: null,
    partialLoadWarning: false,
    ...overrides,
  }
}

describe('MetricsPanel filtered counts', () => {
  const population: BrowseFacetsPayload = {
    ...makeCategoricalFacets('run', ['a', 'b']),
    total_items: 2600,
    metric_keys: ['score', 'class'],
    metrics: {
      score: { categories: [], histogram: { min: 0, max: 1, bins: [1000, 1600], count: 2600 } },
      class: { categories: [
        { code: 0, label: 'Cat', population_count: 2000 },
        { code: 5, label: 'Dog', population_count: 600 },
      ] },
    },
    categoricals: { run: { values: [
      { value: 'a', population_count: 1500 },
      { value: 'b', population_count: 1100 },
    ] } },
  }
  const matches: BrowseFacetsPayload = {
    ...population,
    total_items: 1200,
    metrics: {
      score: { categories: [], histogram: { min: 0, max: 1, bins: [800, 320], count: 1120 } },
      class: { categories: [{ code: 5, label: 'Other spelling', population_count: 500 }] },
    },
    categoricals: { run: { values: [
      { value: 'b', population_count: 400 },
      { value: 'a', population_count: 800 },
    ] } },
  }
  const render = (overrides: Partial<ComponentProps<typeof MetricsPanel>> = {}) => renderToStaticMarkup(
    <MetricsPanel
      items={makeScanPoisonItems()} filteredItems={makeScanPoisonItems()}
      metricKeys={population.metric_keys} categoricalKeys={population.categorical_keys}
      populationItemsComplete={false} filteredItemsComplete={false}
      facets={population} filteredFacets={matches} facetDemand={SINGLE_FIELD_DEMAND}
      filters={{ and: [] }} onSelectMetric={() => {}} onChangeRange={() => {}}
      onChangeCategoricalValues={() => {}} onChangeFilters={() => {}} onFacetDemandAction={() => {}}
      {...overrides}
    />,
  )

  it('uses matching bins and valid counts for each field without scanning a partial page', () => {
    const html = render({ selectedItems: [makeItem('/a.jpg', { score: 0.5 })] })
    expect(html).toContain('Filtered: 1,120 of 2,600. Only images with a value for score are counted.')
    expect(html).toContain('Selected value: 0.5')
    expect(html).toContain('height="50" fill="var(--accent-hover)"')
    expect(html).toContain('height="20" fill="var(--accent-hover)"')
    expect(html).toContain('Filtered: 1,200 of 2,600. Only images with a value for run are counted.')
    expect(textContent(html)).toContain('800 of 1,500')
    expect(textContent(html)).toContain('400 of 1,100')
    const classes = render({ selectedMetric: 'class' })
    expect(textContent(classes)).toContain('0 of 2,000')
    expect(textContent(classes)).toContain('500 of 600')
    expect(classes).toContain('Dog')
    expect(classes).not.toContain('Other spelling')
  })

  it('distinguishes empty, unavailable and failed results while retaining the population', () => {
    const empty = render({ filteredFacets: { ...matches, metrics: {}, categoricals: {}, total_items: 0 } })
    expect(empty.match(/Filtered: 0 of 2,600/g)).toHaveLength(2)
    expect(textContent(empty)).toContain('0 of 1,500')
    expect(render({ filteredFacets: null }).match(/Filtered: — of 2,600/g)).toHaveLength(2)
    const failed = render({
      onRetry: () => {},
      facetFieldStates: { metrics: { score: 'error' }, categoricals: { run: 'settled' } },
    })
    expect(failed).toContain('Filtered count unavailable. Population 2,600.')
    expect(failed).toContain('role="status">Filtered count unavailable.')
    expect(failed).not.toContain('fill="var(--accent-hover)"')
    expect(failed).toContain('score distribution from 0 to 1')
    expect(failed).toContain('Retry loading values')
    expect(failed).toContain('Filtered: 1,200 of 2,600')
  })

  it('reuses the population after Clear and prioritizes complete local results', () => {
    expect(render({ filteredFacets: population }).match(/Filtered: 2,600 of 2,600/g)).toHaveLength(2)
    const local = render({
      filteredItemsComplete: true,
      filteredItems: [{ ...makeItem('/b.jpg', { score: 0.6 }), categoricals: { run: 'b' } }],
    })
    expect(local.match(/Filtered: 1 of 2,600/g)).toHaveLength(2)
    expect(textContent(local)).toContain('1 of 1,100')
  })
})

describe('MetricsPanel', () => {
  it('does not scan item rows while mounted inactive', () => {
    const items = makeScanPoisonItems()
    const demand = {
      metric: { showAll: true, schemaRevision: 0, visibleKeys: ['q1'] },
      categorical: {
        showAll: true,
        schemaRevision: 0,
        selectedKey: 'group',
        visibleKeys: ['group'],
      },
    }

    expect(() => renderToStaticMarkup(
      <MetricsPanel
        active={false}
        items={items}
        filteredItems={items}
        metricKeys={['q1']}
        categoricalKeys={['group']}
        facetDemand={demand}
        onSelectMetric={() => {}}
        onFacetDemandAction={() => {}}
        filters={{ and: [] }}
        onChangeRange={() => {}}
        onChangeCategoricalValues={() => {}}
        onChangeFilters={() => {}}
      />,
    )).not.toThrow()

    expect(() => renderToStaticMarkup(
      <DerivedScorePanel
        active={false}
        items={items}
        metricKeys={['q1']}
        categoricalKeys={['group']}
        derivedMetric={makeDerivedMetricEvaluation()}
        onApplyDerivedMetric={() => {}}
        onRankByDerivedMetric={() => {}}
      />,
    )).not.toThrow()
  })

  it('renders metric filter options from the provided metric key schema', () => {
    const items = [
      makeItem('/a.jpg', { quality_score: 0.2 }),
      makeItem('/b.jpg', { quality_score: 0.8 }),
    ]

    const html = renderToStaticMarkup(
      <MetricsPanel
        items={items}
        filteredItems={items}
        metricKeys={['quality_score']}
        categoricalKeys={[]}
        selectedMetric="quality_score"
        facetDemand={SINGLE_FIELD_DEMAND}
        onSelectMetric={() => {}}
        onFacetDemandAction={() => {}}
        filters={{ and: [] }}
        onChangeRange={() => {}}
        onChangeCategoricalValues={() => {}}
        onChangeFilters={() => {}}
      />,
    )

    expect(html).toContain('data-metric-selector')
    expect(html).not.toContain('data-categorical-selector')
    expect(html).not.toContain('Show all metrics')
    expect(html).toContain('quality_score')
    expect(html).not.toContain('__index_level_0__')
  })

  it('renders categorical filter options when no numeric metrics are present', () => {
    const items = [
      { ...makeItem('/a.jpg'), categoricals: { l0r_viewpoint_family: 'frontal' } },
      { ...makeItem('/b.jpg'), categoricals: { l0r_viewpoint_family: 'profile' } },
    ]

    const html = renderToStaticMarkup(
      <MetricsPanel
        items={items}
        filteredItems={items.slice(0, 1)}
        metricKeys={[]}
        categoricalKeys={['l0r_viewpoint_family']}
        facetDemand={SINGLE_FIELD_DEMAND}
        onSelectMetric={() => {}}
        onFacetDemandAction={() => {}}
        filters={{ and: [] }}
        onChangeRange={() => {}}
        onChangeCategoricalValues={() => {}}
        onChangeFilters={() => {}}
      />,
    )

    expect(html).toContain('data-categorical-selector')
    expect(html).not.toContain('data-metric-selector')
    expect(html).not.toContain('Show all categories')
    expect(html).toContain('l0r_viewpoint_family')
    expect(html).toContain('frontal')
    expect(html).toContain('profile')
    expect(html).toContain('Filtered: 1')
  })

  it('renders categorical domains from facets instead of the loaded item page', () => {
    const items = [
      { ...makeItem('/a.jpg'), categoricals: { original_source: 'ptv03' } },
      { ...makeItem('/b.jpg'), categoricals: { original_source: 'gt' } },
    ]

    const html = renderToStaticMarkup(
      <MetricsPanel
        items={items}
        filteredItems={items}
        metricKeys={[]}
        categoricalKeys={['original_source']}
        facets={{
          version: 1,
          path: '/',
          generated_at: 'test',
          total_items: 4,
          metric_keys: [],
          categorical_keys: ['original_source'],
          dependency_manifest: {
            fields: [],
            metric_keys: [],
            categorical_keys: ['original_source'],
            unknown: false,
          },
          metrics: {},
          categoricals: {
            original_source: {
              values: [
                { value: 'ptv03', population_count: 1 },
                { value: 'gt', population_count: 1 },
                { value: 'synthetic', population_count: 1 },
                { value: 'rapidata', population_count: 1 },
              ],
            },
          },
        }}
        populationItemsComplete={false}
        filteredItemsComplete={false}
        facetDemand={SINGLE_FIELD_DEMAND}
        onSelectMetric={() => {}}
        onFacetDemandAction={() => {}}
        filters={{ and: [] }}
        onChangeRange={() => {}}
        onChangeCategoricalValues={() => {}}
        onChangeFilters={() => {}}
      />,
    )

    expect(html).toContain('ptv03')
    expect(html).toContain('gt')
    expect(html).toContain('synthetic')
    expect(html).toContain('rapidata')
    expect(textContent(html)).toContain('Filtered: —')
  })

  it('does not use loaded-window categorical values when population is incomplete', () => {
    const items = [
      { ...makeItem('/a.jpg'), categoricals: { original_source: 'ptv03' } },
      { ...makeItem('/b.jpg'), categoricals: { original_source: 'gt' } },
    ]

    const html = renderToStaticMarkup(
      <MetricsPanel
        items={items}
        filteredItems={items.slice(0, 1)}
        metricKeys={[]}
        categoricalKeys={['original_source']}
        facetsState="pending"
        populationItemsComplete={false}
        filteredItemsComplete={false}
        facetDemand={SINGLE_FIELD_DEMAND}
        onSelectMetric={() => {}}
        onFacetDemandAction={() => {}}
        filters={{ and: [] }}
        onChangeRange={() => {}}
        onChangeCategoricalValues={() => {}}
        onChangeFilters={() => {}}
      />,
    )

    expect(html).not.toContain('ptv03')
    expect(html).not.toContain('title="gt"')
    expect(html).not.toContain('>gt<')
    expect(textContent(html)).toContain('Filtered: —')
    expect(html).not.toContain('1/1')
    expect(html).toContain('data-facet-state="pending"')
    expect(html).toContain('Loading values for this field…')
  })

  it('distinguishes a pending, failed or empty field list and keeps ordinary filters usable', () => {
    const render = (schemaRequest?: ComponentProps<typeof MetricsPanel>['schemaRequest']) => renderToStaticMarkup(
      <MetricsPanel
        items={[]}
        filteredItems={[]}
        metricKeys={[]}
        categoricalKeys={[]}
        schemaRequest={schemaRequest}
        facetDemand={SINGLE_FIELD_DEMAND}
        filters={{ and: [] }}
        onSelectMetric={() => {}}
        onFacetDemandAction={() => {}}
        onChangeRange={() => {}}
        onChangeCategoricalValues={() => {}}
        onChangeFilters={() => {}}
      />,
    )
    const pending = render({ state: 'pending' })
    const failed = render({ state: 'error', retry: () => {}, retrying: false })
    const empty = render()
    expect(pending).toMatch(/data-attributes-card[^>]*hidden/)
    expect(pending).not.toContain('No values found')
    expect(failed.match(/Retry loading fields/g)).toHaveLength(1)
    for (const available of [failed, empty]) {
      expect(available).toContain('data-attributes-card')
      expect(available).not.toMatch(/data-attributes-card[^>]*hidden/)
      expect(available).not.toContain('facet-selector')
    }
    expect(empty).not.toContain('Retry')
  })

  it('offers one retry at the first failed group unless local values are complete', () => {
    const render = (metric: 'error' | 'settled', complete = false) => renderToStaticMarkup(
      <MetricsPanel
        items={[]}
        filteredItems={[]}
        metricKeys={['quality']}
        categoricalKeys={['group']}
        facetDemand={SINGLE_FIELD_DEMAND}
        facetsState="error"
        facetFieldStates={{ metrics: { quality: metric }, categoricals: { group: 'error' } }}
        populationItemsComplete={complete}
        onRetry={() => {}}
        filters={{ and: [] }}
        onSelectMetric={() => {}}
        onFacetDemandAction={() => {}}
        onChangeRange={() => {}}
        onChangeCategoricalValues={() => {}}
        onChangeFilters={() => {}}
      />,
    )
    const both = render('error')
    const categoryOnly = render('settled')
    expect(both.match(/Retry loading values/g)).toHaveLength(1)
    expect(both.indexOf('Retry loading values')).toBeLessThan(both.indexOf('data-metric-selector'))
    expect(categoryOnly.match(/Retry loading values/g)).toHaveLength(1)
    expect(categoryOnly.indexOf('Retry loading values')).toBeGreaterThan(categoryOnly.indexOf('>Category<'))
    expect(render('error', true)).not.toContain('Retry loading values')
  })

  it('renders the derived score card even when no source inputs exist', () => {
    const html = renderToStaticMarkup(
      <DerivedScorePanel
        items={[]}
        metricKeys={[]}
        categoricalKeys={[]}
        derivedMetric={makeDerivedMetricEvaluation()}
        onApplyDerivedMetric={() => {}}
        onRankByDerivedMetric={() => {}}
      />,
    )

    expect(html).toContain('Derived Score')
    expect(html).toContain('No score inputs in this view.')
  })

  it('keeps selected values in reserved card regions instead of inserting a summary card', () => {
    const items = [
      makeItem('/Run 1/a.jpg', { quality_score: 0.2 }),
      makeItem('/Run 1/b.jpg', { quality_score: 0.8 }),
    ]
    const render = (selectedItems: BrowseItemPayload[]) => renderToStaticMarkup(
      <MetricsPanel
        folder="/Run 1"
        items={items}
        filteredItems={items}
        metricKeys={['quality_score']}
        categoricalKeys={[]}
        selectedItems={selectedItems}
        selectedMetric="quality_score"
        facetDemand={SINGLE_FIELD_DEMAND}
        onSelectMetric={() => {}}
        onFacetDemandAction={() => {}}
        filters={{ and: [] }}
        onChangeRange={() => {}}
        onChangeCategoricalValues={() => {}}
        onChangeFilters={() => {}}
      />,
    )

    const html = render(items)
    expect(html).not.toContain('Selected metrics')
    expect(html).toContain('2 selected')
    expect(html).toContain('data-metric-card-host="quality_score"')
    expect(render(items.slice(0, 1))).not.toContain('in Run 1')
    const update = render([makeItem('/Run 10/a.jpg', { quality_score: 0.4 })])
    expect(update).toContain('in Run 1')
    expect(update).toContain('Selected value: 0.4')
  })

  it('keeps the derived categorical value control app-owned across facet states', () => {
    const html = renderToStaticMarkup(
      <DerivedScorePanel
        items={[{ ...makeItem('/a.jpg'), categoricals: { dataset_from: 'partial-only' } }]}
        metricKeys={['q1']}
        categoricalKeys={['dataset_from']}
        facetsState="pending"
        populationItemsComplete={false}
        derivedMetric={makeDerivedMetricEvaluation({
          spec: {
            version: 1,
            id: 'score_v1',
            name: 'new_score',
            intercept: 0,
            numericTerms: [{ key: 'q1', weight: 1, missing: 'invalid', zNormalize: false }],
            categoricalTerms: [{ key: 'dataset_from', value: 'custom', weight: 1 }],
          },
        })}
        onApplyDerivedMetric={() => {}}
        onRankByDerivedMetric={() => {}}
      />,
    )

    expect(html).toContain('data-facet-state="pending"')
    expect(html).toContain('role="combobox"')
    expect(html).toContain('value="custom"')
    expect(html).not.toContain('<select')
  })

  it('distinguishes explicit empty Derived facets from partial local errors', () => {
    const derivedMetric = makeDerivedMetricEvaluation({
      spec: {
        version: 1,
        id: 'score_v1',
        name: 'new_score',
        intercept: 0,
        numericTerms: [{ key: 'q1', weight: 1, missing: 'invalid', zNormalize: false }],
        categoricalTerms: [{ key: 'dataset_from', value: 'custom', weight: 1 }],
      },
    })
    const render = (props: Partial<ComponentProps<typeof DerivedScorePanel>>) => (
      renderToStaticMarkup(
        <DerivedScorePanel
          items={[{ ...makeItem('/a.jpg'), categoricals: { dataset_from: 'partial-only' } }]}
          metricKeys={['q1']}
          categoricalKeys={['dataset_from']}
          populationItemsComplete={false}
          derivedMetric={derivedMetric}
          onRetry={() => {}}
          onApplyDerivedMetric={() => {}}
          onRankByDerivedMetric={() => {}}
          {...props}
        />,
      )
    )

    const empty = render({ facets: makeCategoricalFacets('dataset_from', []) })
    const error = render({ facetsState: 'error' })

    expect(empty).toContain('data-derived-categorical-value="0" data-facet-state="empty"')
    expect(empty).not.toContain('Retry loading values')
    expect(error).toContain('data-derived-categorical-value="0" data-facet-state="error"')
    expect(error.match(/Retry loading values/g)).toHaveLength(1)
    expect(error).not.toContain('partial-only')
  })

  it('keeps Derived numeric histograms pending until population facets settle', () => {
    const html = renderToStaticMarkup(
      <DerivedScorePanel
        items={[makeItem('/partial.jpg', { q1: 0.5 })]}
        metricKeys={['q1']}
        categoricalKeys={[]}
        facetsState="pending"
        populationItemsComplete={false}
        derivedMetric={makeDerivedMetricEvaluation({
          spec: {
            version: 1,
            id: 'score_v1',
            name: 'new_score',
            intercept: 0,
            numericTerms: [{ key: 'q1', weight: 1, missing: 'invalid', zNormalize: false }],
            categoricalTerms: [],
          },
        })}
        onApplyDerivedMetric={() => {}}
        onRankByDerivedMetric={() => {}}
      />,
    )

    expect(html).toContain('data-derived-metric-histogram="q1" data-facet-state="pending"')
    expect(html).toContain('Loading values…')
    expect(html).not.toContain('No numeric values')
  })

  it('previews the loaded sample once every source field has settled', () => {
    const sample = {
      histogram: { min: 0, max: 1, bins: [0, 1], count: 1 },
      populationItemsComplete: false,
    }
    expect(resolveScorePreviewState({ ...sample, requiredStates: ['ready', 'pending'] })).toBe('pending')
    expect(resolveScorePreviewState({ ...sample, requiredStates: ['ready', 'ready'] })).toBe('ready')
    expect(resolveScorePreviewState({ ...sample, requiredStates: ['ready'], projectionFailed: true })).toBe('error')
    expect(resolveScorePreviewState({ ...sample, histogram: null, requiredStates: ['empty'] })).toBe('empty')
  })

  it('makes the Derived score preview terminal on source-facet errors', () => {
    expect(resolveScorePreviewState({
      histogram: null,
      populationItemsComplete: false,
      requiredStates: [],
    })).toBe('empty')
    expect(resolveScorePreviewState({
      histogram: null,
      populationItemsComplete: false,
      requiredStates: ['ready', 'error'],
    })).toBe('error')
    expect(resolveScorePreviewState({
      histogram: null,
      populationItemsComplete: true,
      requiredStates: ['error'],
    })).toBe('empty')
  })

  it('allows backend ranking without loading every source metric into card entities', () => {
    const html = renderToStaticMarkup(
      <DerivedScorePanel
        items={[makeItem('/a.jpg')]}
        metricKeys={['q1']}
        categoricalKeys={[]}
        derivedMetric={makeDerivedMetricEvaluation()}
        backendAuthoritative
        onApplyDerivedMetric={() => {}}
        onRankByDerivedMetric={() => {}}
      />,
    )

    const rankButton = html.match(/<button[^>]*data-derived-score-rank[^>]*>/)?.[0]
    expect(rankButton).toBeDefined()
    expect(rankButton).not.toContain('disabled')
    expect(html.match(/new_score = 0 \+ 1\*q1/g)).toHaveLength(1)
    expect(html).toContain('data-formula-mode="current"')
    expect(html).not.toContain('data-derived-formula-apply')
    expect(html).not.toContain('data-derived-formula-use-current')
  })

  it('settles unavailable score inputs without waiting for nonexistent facet requests', () => {
    const html = renderToStaticMarkup(
      <DerivedScorePanel
        items={[makeItem('/a.jpg')]}
        metricKeys={['q1']}
        categoricalKeys={[]}
        populationItemsComplete={false}
        facetFieldStates={{ metrics: {}, categoricals: {} }}
        derivedMetric={makeDerivedMetricEvaluation({
          spec: {
            version: 1,
            id: 'stale_score',
            name: 'Stale score',
            intercept: 0,
            numericTerms: [{ key: 'q_old', weight: 1, missing: 'zero', zNormalize: false }],
            categoricalTerms: [{ key: 'light', value: 'Dark', weight: 1 }],
          },
        })}
        backendAuthoritative
        onApplyDerivedMetric={() => {}}
        onRankByDerivedMetric={() => {}}
      />,
    )

    const rankButton = html.match(/<button[^>]*data-derived-score-rank[^>]*>/)?.[0]
    expect(rankButton).toBeDefined()
    expect(rankButton).toContain('disabled')
    expect(html.match(/<button[^>]*data-derived-score-apply[^>]*>/)?.[0]).toContain('disabled')
    expect(html).toContain('Unavailable inputs: light, q_old.')
    expect(html).not.toContain('data-facet-state="pending"')
    expect(html.match(/<button[^>]*aria-describedby="derived-score-status"/g)).toHaveLength(2)
    expect(html.match(/<textarea[^>]*aria-describedby="derived-score-status"/g)).toHaveLength(1)
  })

  it('uses derived metric display names in primary metric labels', () => {
    const items = [
      makeItem('/a.jpg', { '@derived/rubric_1': 0.2 }),
      makeItem('/b.jpg', { '@derived/rubric_1': 0.8 }),
    ]

    const html = renderToStaticMarkup(
      <MetricsPanel
        items={items}
        filteredItems={items}
        metricKeys={['@derived/rubric_1']}
        categoricalKeys={[]}
        metricDisplayNames={{ '@derived/rubric_1': 'Rubric score' }}
        selectedMetric="@derived/rubric_1"
        facetDemand={SINGLE_FIELD_DEMAND}
        onSelectMetric={() => {}}
        onFacetDemandAction={() => {}}
        filters={{ and: [] }}
        onChangeRange={() => {}}
        onChangeCategoricalValues={() => {}}
        onChangeFilters={() => {}}
      />,
    )

    expect(html).toContain('Rubric score')
    expect(html).not.toContain('>@derived/rubric_1<')
  })
})
