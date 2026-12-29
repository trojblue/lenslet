import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import CategoricalCard from '../CategoricalCard'
import MetricCategoryCard from '../MetricCategoryCard'
import MetricHistogramCard from '../MetricHistogramCard'

describe('stable metric card regions', () => {
  it('aligns a constant server distribution, filtered bars and selected value at one point', () => {
    const html = renderToStaticMarkup(
      <MetricHistogramCard
        metricKey="confidence"
        populationValues={[]}
        populationHistogram={{ min: 0, max: 0, count: 2, bins: [2, 0, 0, 0] }}
        filteredValues={[0]}
        selectedValues={[0]}
        filters={{ and: [] }}
        onChangeRange={() => {}}
      />,
    )

    expect(html).toContain('confidence distribution at 0')
    expect(html.match(/placeholder="0"/g)).toHaveLength(2)
    expect(html).toContain('x="1.55" y="0" width="0.9" height="100"')
    expect(html).toContain('x="1.55" y="50" width="0.9" height="50"')
    expect(html).toContain('x1="2"')
  })

  it('keeps empty hints compact on focus and exposes each precise endpoint', () => {
    const values = [1.215798747233876e-6, 0.999996562346]
    const html = renderToStaticMarkup(
      <MetricHistogramCard metricKey="quality" populationValues={values} filteredValues={values}
        filters={{ and: [] }} onChangeRange={() => {}} />,
    )
    expect(html).toContain('placeholder="≈0.00000122"')
    expect(html).toContain('placeholder="≈0.99999656"')
    for (const value of ['1.215798747233876e-6', '0.999996562346']) {
      expect(html).toContain(`title="${value}"`)
      expect(html).toContain(`aria-description="${value}"`)
    }
    expect(html.match(/value=""/g)).toHaveLength(2)
  })

  it('clips an open highlight to the plot without supplying its missing endpoint', () => {
    const render = (max: number) => renderToStaticMarkup(
      <MetricHistogramCard
        metricKey="quality"
        populationValues={[1, 5]}
        filteredValues={[]}
        filters={{ and: [{ metricRange: { key: 'quality', max } }] }}
        onChangeRange={() => {}}
      />,
    )
    const partial = render(2)
    expect(partial).toContain('placeholder="No minimum"')
    expect(partial).not.toContain('value="1"')
    expect(partial).toContain('value="2"')
    expect(partial).toContain('x="0" y="0" width="10" height="100"')
    expect(render(0)).not.toContain('vector-effect="non-scaling-stroke"')
  })

  it('shows the exact committed bounds, including a full-domain or out-of-domain filter', () => {
    const render = (min: number, max: number) => renderToStaticMarkup(
      <MetricHistogramCard
        metricKey="quality"
        populationValues={[0, 1]}
        filteredValues={[]}
        filters={{ and: [{ metricRange: { key: 'quality', min, max } }] }}
        onChangeRange={() => {}}
      />,
    )
    const full = render(0, 1)
    expect(full).toContain('value="0"')
    expect(full).toContain('value="1"')
    expect(full).toContain('quality distribution from 0 to 1')
    const outside = render(2, 3)
    expect(outside).toContain('value="2"')
    expect(outside).toContain('value="3"')
    expect(outside).not.toContain('vector-effect="non-scaling-stroke"')
  })

  it('does not pin an out-of-domain viewer selection to the edge of a different distribution', () => {
    const render = (values: number[]) => renderToStaticMarkup(
      <MetricHistogramCard
        metricKey="quality"
        populationValues={[0, 1]}
        filteredValues={[0, 1]}
        selectedValues={values}
        filters={{ and: [] }}
        onChangeRange={() => {}}
      />,
    )
    const single = render([42])
    expect(single).toContain('Selected value: 42')
    expect(single).not.toContain('<line')
    expect(render([-1, 2])).not.toContain('data-histogram-series="selection"')
  })

  it('marks sparse selected bins without scaling their heights up to the selection', () => {
    const values = [...Array(10000).fill(0), 1]
    const render = (selectedValues: number[]) => renderToStaticMarkup(
      <MetricHistogramCard metricKey="quality" populationValues={values} filteredValues={values}
        selectedValues={selectedValues} filters={{ and: [] }} onChangeRange={() => {}} />,
    )
    const sparse = render([0, 1]).split('data-histogram-series="selection"')[1]
    expect(sparse).toContain('data-selection-ticks')
    expect(sparse).toContain('height="1.5"')
    expect(render(values.slice(0, 2000))).not.toContain('data-selection-ticks')
  })

  it('distinguishes missing, zero, and partially populated selections in one summary', () => {
    const render = (selectionSize: number, selectedValues: number[]) => renderToStaticMarkup(
      <MetricHistogramCard
        metricKey="quality"
        populationValues={[0, 1]}
        filteredValues={[0, 1]}
        selectedValues={selectedValues}
        selectionSize={selectionSize}
        filters={{ and: [] }}
        onChangeRange={() => {}}
      />,
    )
    expect(render(0, [])).toContain('No selection')
    expect(render(1, [])).toContain('Value: Missing')
    for (const [value, label] of [
      [0, '0'], [0.24016, '0.24016'], [-0.62022, '-0.62022'], [1 + Number.EPSILON, '≈1'],
      [1.123456789, '≈1.12345679'], [-2.678987654e-13, '≈-2.67899e-13'], [Number.MIN_VALUE, '5e-324'],
    ] as const) {
      const html = render(1, [value])
      const text = html.replace(/<span class="sr-only[^"]*">[^<]*<\/span>/g, '').replace(/<[^>]*>/g, '')
      expect(text).toContain(`Value:${label}`)
      expect(html).toContain(`title="Selected value: ${value}"`)
      expect(html).toContain(`<span class="sr-only select-none">Selected value: ${value}</span>`)
    }
    expect(render(2, [0, 1])).toContain('2 selected')
    const partial = render(2, [1])
    expect(partial).toContain('2 selected, 1 missing')
    expect(partial).toContain('data-histogram-series="selection"')
    expect(partial).not.toContain('Selected value:')
  })

  it('projects a restored range edit only for the matching committed filter', () => {
    const edits = new Map([['quality', {
      filterIdentity: JSON.stringify(['quality', 0.4, 0.8]),
      value: { max: { value: '0.1', badInput: false }, showError: true },
    }]])
    const render = (min: number) => renderToStaticMarkup(
      <MetricHistogramCard
        metricKey="quality"
        edits={edits}
        populationValues={[0, 1]}
        filteredValues={[]}
        filters={{ and: [{ metricRange: { key: 'quality', min, max: 0.8 } }] }}
        onChangeRange={() => {}}
      />,
    )
    expect(render(0.4)).toContain('Min exceeds Max.')
    expect(render(0.3)).not.toContain('aria-invalid')
  })

  it('distinguishes missing categories from an unresolved or failed selection', () => {
    const render = (selectionSize: number | 'pending' | 'error', selectedCount = 0) => renderToStaticMarkup(
      <CategoricalCard
        categoricalKey="dataset_from"
        buckets={[{ value: 'gt', populationCount: 793, filteredCount: 793, selectedCount }]}
        selectionSize={selectionSize}
        filters={{ and: [] }}
        onChangeValues={() => {}}
      />,
    )
    expect(render('pending')).toContain('Selected: —')
    expect(render('error')).toContain('Value unavailable')
    expect(render(1)).toContain('Value: Missing')
    expect(render(1, 1)).toContain('1 selected')
    expect(render(1, 1)).toContain('title="Selected value: gt"')
    expect(render(2, 1)).not.toContain('Selected value: gt')
    expect(render('pending', 1)).not.toContain('Selected value: gt')
    expect(render(4, 2)).toContain('4 selected, 2 missing')
  })

  it('keeps categorical Clear in one slot without rendering redundant Active copy', () => {
    const render = (active: boolean) => renderToStaticMarkup(
      <CategoricalCard
        categoricalKey="dataset_from"
        buckets={[
          { value: 'gt', populationCount: 793, filteredCount: 793, selectedCount: 1 },
          { value: 'synthetic', populationCount: 792, filteredCount: 792, selectedCount: 0 },
        ]}
        filters={{ and: active ? [{ categoricalIn: { key: 'dataset_from', values: ['gt'] } }] : [] }}
        onChangeValues={() => {}}
      />,
    )

    const inactive = render(false)
    const active = render(true)
    expect(inactive).toContain('data-card-action="clear"')
    expect(inactive).toContain('invisible')
    expect(active).toContain('data-card-action="clear"')
    expect(active).toContain('aria-label="Clear dataset_from filter"')
    expect(active).toContain('aria-orientation="vertical"')
    expect(active).toContain('title="1 selected"')
    expect(active).toContain('class="sr-only"> selected</span>')
    expect(active.match(/tabindex="0"/g)).toHaveLength(1)
    expect(active.match(/tabindex="-1"/g)).toHaveLength(1)
    expect(active).not.toContain('Active:')
    const activeClear = active.match(/<button[^>]*data-card-action="clear"[^>]*>/)?.[0]
    expect(activeClear).toBeDefined()
    expect(activeClear).not.toContain('invisible')
  })

  it('keeps metric-category Clear in one slot without rendering redundant Active copy', () => {
    const html = renderToStaticMarkup(
      <MetricCategoryCard
        metricKey="quality_class"
        categories={[
          { code: 0, label: 'low', populationCount: 10, filteredCount: 10, selectedCount: 0 },
          { code: 1, label: 'high', populationCount: 10, filteredCount: 10, selectedCount: 0 },
        ]}
        filters={{ and: [{ metricRange: { key: 'quality_class', min: 1, max: 1 } }] }}
        onChangeRange={() => {}}
      />,
    )

    expect(html).toContain('data-card-action="clear"')
    expect(html).not.toContain('Active:')
  })

  it('uses one fixed no-wrap histogram information slot', () => {
    const html = renderToStaticMarkup(
      <MetricHistogramCard
        metricKey="quality_score"
        populationValues={[0, 0.5, 1]}
        filteredValues={[0, 0.5, 1]}
        filters={{ and: [{ metricRange: { key: 'quality_score', min: 0.25, max: 0.75 } }] }}
        onChangeRange={() => {}}
      />,
    )

    expect(html).toContain('data-histogram-footer="true"')
    expect(html).toContain('whitespace-nowrap')
    expect(html).toContain('quality_score distribution from 0 to 1')
    expect(html).toContain('value="0.25"')
    expect(html).toContain('value="0.75"')
    expect(html).toContain('data-card-action="clear"')
  })

  it('marks rounded ticks and readings while preserving the exact score and endpoints', () => {
    const max = 0.9999849576361131
    const html = renderToStaticMarkup(
      <MetricHistogramCard
        metricKey="score"
        populationValues={[0, max]}
        filteredValues={[max]}
        selectedValues={[max]}
        filters={{ and: [{ metricRange: { key: 'score', min: 0.3 } }] }}
        onChangeRange={() => {}}
      />,
    )
    expect(html).toContain(`Selected value: ${max}`)
    expect(html).toContain(`score distribution from 0 to ${max}`)
    const footer = html.split('data-histogram-footer')[1]
    expect(footer).toContain(`title="${max}"`)
    expect(footer.replace(/<[^>]+>/g, '')).toContain('0≈0.99998')
  })

  it('rounds the resting display without changing either input or hiding narrow intervals', () => {
    const min = 0.123456789
    const fields = (max: number) => renderToStaticMarkup(
      <MetricHistogramCard
        metricKey="score" populationValues={[0, 1]} filteredValues={[0, 1]}
        filters={{ and: [{ metricRange: { key: 'score', min, max } }] }}
        onChangeRange={() => {}}
      />,
    ).split('histogram-fields')[1]
    const ordinary = fields(0.9555555555555556)
    expect(ordinary).toContain('value="0.123456789"')
    expect(ordinary).toContain('value="0.9555555555555556"')
    expect(ordinary.replace(/<[^>]+>/g, '')).toContain('Min≈0.12345679Max≈0.95555556')
    const narrow = fields(0.123456791)
    expect(narrow).not.toContain('≈')
    expect(narrow).toContain('value="0.123456789"')
    expect(narrow).toContain('value="0.123456791"')
  })

  it('uses the supplied bin count for the plot, overlays and selection marker', () => {
    const html = renderToStaticMarkup(
      <MetricHistogramCard
        metricKey="quality_score"
        populationValues={[]}
        populationHistogram={{ min: 0, max: 1, count: 3, bins: [1, 0, 1, 1] }}
        filteredValues={[0, 1]}
        selectedValues={[1]}
        filters={{ and: [] }}
        onChangeRange={() => {}}
      />,
    )

    expect(html).toContain('viewBox="0 0 4 100"')
    expect(html.match(/<rect /g)).toHaveLength(8)
    expect(html).toContain('x1="3.5"')
  })

  it('uses the same fixed card and body shells for pending, empty, and ready content', () => {
    const render = (state: 'pending' | 'error' | 'ready', values: number[]) => renderToStaticMarkup(
      <MetricHistogramCard
        metricKey="quality_score"
        populationValues={values}
        filteredValues={values}
        state={state}
        filters={{ and: [] }}
        onChangeRange={() => {}}
      />,
    )

    for (const html of [render('pending', []), render('error', []), render('ready', []), render('ready', [1, 2])]) {
      expect(html).toContain('ui-card flex h-96 flex-col')
      expect(html).toContain('data-histogram-footer="true"')
      expect(html).toContain('data-card-action="clear"')
    }
  })

  it('keeps header and row count roles present when filtering and selection are inactive', () => {
    const html = renderToStaticMarkup(
      <CategoricalCard
        categoricalKey="dataset_from"
        buckets={[
          { value: 'gt', populationCount: 10, filteredCount: 0, selectedCount: 0 },
        ]}
        filters={{ and: [] }}
        scope={{ filtered: 'unknown' }}
        onChangeValues={() => {}}
      />,
    )

    expect(html).toContain('data-count-role="filtered"')
    expect(html).toContain('Filtered: —')
    expect(html).toContain('data-count-role="selected"')
    expect(html).toContain('No selection')
    expect(html).toContain('data-count-role="row-selected"')
    expect(html).toContain('data-count-role="row-filtered-population"')
  })
})
