import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ComponentProps } from 'react'
import { makeItem } from '../../../../lib/__tests__/fixtures'
import MetricRangePanel from '../MetricRangePanel'

function renderPanel({
  selectedMetric = 'quality_score',
  ...props
}: Partial<ComponentProps<typeof MetricRangePanel>>) {
  return renderToStaticMarkup(
    <MetricRangePanel
      items={[]}
      filteredItems={[]}
      metricKeys={[selectedMetric]}
      selectedMetric={selectedMetric}
      demand={{ showAll: false, schemaRevision: 0, startIndex: 0, visibleKeys: [] }}
      onSelectMetric={() => {}}
      onDemandAction={() => {}}
      filters={{ and: [] }}
      onChangeRange={() => {}}
      {...props}
    />,
  )
}

describe('MetricRangePanel', () => {
  it('renders provided metric keys in the metric selector', () => {
    const items = [
      makeItem('/a.jpg', { metrics: { quality_score: 0.9 } }),
      makeItem('/b.jpg', { metrics: { quality_score: 0.2 } }),
    ]
    const html = renderPanel({ items, filteredItems: structuredClone(items) })

    expect(html).toContain('data-metric-selector')
    expect(html).toContain('data-metric-card-host="quality_score"')
    expect(html).toContain('quality_score')
    expect(html).toContain('Filtered: 2 of 2')
    expect(html.replace(/<[^>]+>/g, '')).toContain('Population: 2')
  })

  it('renders classification metric labels as category choices', () => {
    const key = 'l0p_style_family'
    const items = [
      makeItem('/a.jpg', { metrics: { [key]: 0 }, metric_labels: { [key]: 'anime' } }),
      makeItem('/b.jpg', { metrics: { [key]: 1 }, metric_labels: { [key]: 'photographic' } }),
    ]
    const html = renderPanel({
      selectedMetric: key,
      items,
      filteredItems: [structuredClone(items[0])],
    })

    expect(html).toContain('anime')
    expect(html).toContain('photographic')
    expect(html).toContain('Filtered: 1')
    expect(html.replace(/<[^>]+>/g, '')).toContain('0 of 1')
  })

  it('keeps the population histogram domain while a metric range is selected', () => {
    const html = renderPanel({
      facets: {
        version: 1,
        path: '/',
        generated_at: 'test',
        total_items: 100,
        metric_keys: ['quality_score'],
        categorical_keys: [],
        metrics: {
          quality_score: {
            histogram: {
              bins: Array.from({ length: 40 }, (_, index) => index === 0 ? 100 : 0),
              min: 0,
              max: 100,
              count: 100,
            },
            categories: [],
          },
        },
        categoricals: {},
        dependency_manifest: {
          fields: [],
          metric_keys: ['quality_score'],
          categorical_keys: [],
          unknown: false,
        },
      },
      populationItemsComplete: false,
      filteredItemsComplete: false,
      filters: { and: [{ metricRange: { key: 'quality_score', min: 40, max: 60 } }] },
    })

    expect(html).toContain('Filtered: — of 100')
    expect(html.replace(/<[^>]+>/g, '')).toContain('Population: 100')
    expect(html).toContain('placeholder="0"')
    expect(html).toContain('placeholder="100"')
    expect(html).toContain('quality_score distribution from 0 to 100')
    expect(html).toContain('value="40"')
    expect(html).toContain('value="60"')
  })

  it('does not substitute a complete filtered slice for a pending population', () => {
    const items = [
      makeItem('/a.jpg', { metrics: { quality_score: 0.4 } }),
      makeItem('/b.jpg', { metrics: { quality_score: 0.6 } }),
    ]
    const html = renderPanel({
      items,
      filteredItems: items,
      populationItemsComplete: false,
      filteredItemsComplete: true,
      facetsState: 'pending',
      filters: { and: [{ metricRange: { key: 'quality_score', min: 0.4, max: 0.6 } }] },
    })

    expect(html).toContain('data-facet-state="pending"')
    expect(html).toContain('Loading values for this metric…')
    expect(html.replace(/<[^>]+>/g, '')).not.toContain('Population: 2')
  })
})
