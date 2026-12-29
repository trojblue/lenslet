import { describe, expect, it } from 'vitest'

import {
  INITIAL_METRICS_FACET_DEMAND_OWNER,
  facetSchemaKey,
  filteredFacetKeys,
  resolveMetricsFacetDemand,
  resolveMetricsFacetFields,
  updateMetricsFacetDemandOwner,
} from '../facetDemand'

const metricKeys = Array.from({ length: 30 }, (_, index) => `metric_${index}`)
const categoricalKeys = Array.from({ length: 30 }, (_, index) => `category_${index}`)

describe('metrics facet demand ownership', () => {
  it('opens the first active filter of each kind available in this schema', () => {
    const filters = { and: [
      { metricRange: { key: 'absent', min: 0, max: 1 } },
      { categoricalIn: { key: 'absent', values: ['unused'] } },
      { metricRange: { key: 'metric_9', min: 0, max: 1 } },
      { metricRange: { key: 'metric_1', min: 0, max: 1 } },
      { categoricalIn: { key: 'category_7', values: ['validation'] } },
    ] }
    expect(filteredFacetKeys(filters, metricKeys, categoricalKeys)).toEqual({
      metric: 'metric_9',
      categorical: 'category_7',
    })
    expect(filteredFacetKeys(filters, [], [])).toEqual({})
  })

  it('keeps edited fields in place through reorders and clears, and follows newly loaded filters', () => {
    const fields = (index: number) => [
      { metricRange: { key: metricKeys[index], min: 0, max: 1 } },
      { categoricalIn: { key: categoricalKeys[index], values: ['validation'] } },
    ]
    const filters = { and: [...fields(2), ...fields(3)] }
    const chosen = filteredFacetKeys(filters, metricKeys, categoricalKeys)
    const previous = { ...chosen, filters }
    for (const and of [[...fields(3), ...fields(2)], fields(3), []]) {
      expect(filteredFacetKeys({ and }, metricKeys, categoricalKeys, previous)).toEqual(chosen)
    }
    expect(filteredFacetKeys({ and: fields(4) }, metricKeys, categoricalKeys, previous)).toEqual({
      metric: 'metric_4',
      categorical: 'category_4',
    })
    expect(filteredFacetKeys(filters, metricKeys.slice(3), categoricalKeys.slice(3), previous)).toEqual({
      metric: 'metric_3',
      categorical: 'category_3',
    })
  })

  it('opens a missing-value filter on a shared link and keeps focus when it replaces a range', () => {
    const missing = { metricMissing: { key: 'metric_9' } }
    const range = { metricRange: { key: 'metric_7', min: 0 } }
    const filters = { and: [missing, range] }
    expect(filteredFacetKeys(filters, metricKeys, [])).toEqual({ metric: 'metric_9' })
    const previous = { metric: 'metric_7', filters: { and: [range, missing] } }
    expect(filteredFacetKeys({ and: [missing] }, metricKeys, [], previous)).toEqual({ metric: 'metric_7' })
  })

  it('suppresses Show all only while the field group has fewer than two choices', () => {
    const owner = updateMetricsFacetDemandOwner(
      INITIAL_METRICS_FACET_DEMAND_OWNER,
      {
        type: 'set-show-all', kind: 'categorical', showAll: true, schemaRevision: 0,
        fields: categoricalKeys, selected: categoricalKeys[0],
      },
      'reset-a',
    )
    expect(resolveMetricsFacetDemand(owner, 'reset-b', [], ['group']).categorical.showAll).toBe(false)
    expect(resolveMetricsFacetDemand(owner, 'reset-a', [], categoricalKeys).categorical.showAll).toBe(true)
  })

  it.each(['metric', 'categorical'] as const)('opens at the displayed %s and retains a manual Home', kind => {
    const keys = Array.from({ length: 90 }, (_, i) => 'field_' + i)
    const open = {
      type: 'set-show-all', kind, showAll: true, fields: keys,
      schemaRevision: 0, selected: keys[51],
    } as const
    const owner = updateMetricsFacetDemandOwner(INITIAL_METRICS_FACET_DEMAND_OWNER, open, 'a')
    const first = resolveMetricsFacetDemand(owner, 'a', keys, keys)[kind]
    expect(first.startIndex).toBe(51)
    expect(first.visibleKeys).toHaveLength(24)
    expect(first.visibleKeys).toContain(keys[51])
    const scrolled = updateMetricsFacetDemandOwner(owner, {
      type: 'set-visible-keys', kind, keys: keys.slice(0, 24), schemaRevision: 0, schemaKey: facetSchemaKey(keys),
    }, 'a')
    const closed = updateMetricsFacetDemandOwner(scrolled, { ...open, showAll: false }, 'a')
    const reopened = updateMetricsFacetDemandOwner(closed, { ...open, selected: keys[72] }, 'a')
    expect(resolveMetricsFacetDemand(reopened, 'a', keys, keys)[kind]).toEqual({
      ...first, visibleKeys: keys.slice(0, 24),
    })
    const reset = updateMetricsFacetDemandOwner(closed, { ...open, selected: keys[72] }, 'b')
    expect(resolveMetricsFacetDemand(reset, 'b', keys, keys)[kind].startIndex).toBe(72)

    const resetWhileOpen = updateMetricsFacetDemandOwner(owner, { ...open, showAll: false }, 'b')
    const reused = updateMetricsFacetDemandOwner(resetWhileOpen, open, 'b')
    expect(resolveMetricsFacetDemand(reused, 'b', keys, keys)[kind].startIndex).toBe(0)
  })

  it('derives selected field requirements without child registration', () => {
    const demand = resolveMetricsFacetDemand(
      INITIAL_METRICS_FACET_DEMAND_OWNER,
      'reset-a',
      metricKeys,
      categoricalKeys,
    )

    expect(resolveMetricsFacetFields(
      demand,
      'metric_5',
      metricKeys,
      categoricalKeys,
    )).toEqual({
      metric_keys: ['metric_5'],
      categorical_keys: ['category_0'],
    })
  })

  it('owns Show-all and scroll batches in the same action update', () => {
    const shown = updateMetricsFacetDemandOwner(
      INITIAL_METRICS_FACET_DEMAND_OWNER,
      {
        type: 'set-show-all', kind: 'metric', showAll: true, schemaRevision: 0,
        fields: metricKeys, selected: metricKeys[0],
      },
      'reset-a',
    )
    const scrolled = updateMetricsFacetDemandOwner(
      shown,
      {
        type: 'set-visible-keys',
        kind: 'metric',
        schemaKey: facetSchemaKey(metricKeys),
        schemaRevision: 0,
        keys: metricKeys.slice(24),
      },
      'reset-a',
    )
    const demand = resolveMetricsFacetDemand(
      scrolled,
      'reset-a',
      metricKeys,
      categoricalKeys,
    )

    expect(resolveMetricsFacetFields(
      demand,
      'metric_0',
      metricKeys,
      categoricalKeys,
    ).metric_keys).toEqual(metricKeys.slice(24))
  })

  it('preserves Show-all but re-seeds its batch at a hard reset', () => {
    const owner = updateMetricsFacetDemandOwner(
      {
        ...INITIAL_METRICS_FACET_DEMAND_OWNER,
        metric: {
          showAll: true,
          batch: {
            resetKey: 'reset-a',
            schemaKey: facetSchemaKey(metricKeys),
            schemaRevision: 0,
            startIndex: 25,
            keys: metricKeys.slice(24),
          },
        },
      },
      {
        type: 'set-show-all', kind: 'metric', showAll: true, schemaRevision: 0,
        fields: metricKeys, selected: metricKeys[0],
      },
      'reset-a',
    )

    const demand = resolveMetricsFacetDemand(
      owner,
      'reset-b',
      metricKeys,
      categoricalKeys,
      undefined,
      'category_4',
    )

    expect(demand.metric).toEqual({
      showAll: true,
      schemaRevision: 0,
      startIndex: 0,
      visibleKeys: metricKeys.slice(0, 24),
    })
    expect(demand.categorical.selectedKey).toBe('category_4')
  })

  it('re-seeds a visible batch when the field schema changes in place', () => {
    const owner = updateMetricsFacetDemandOwner(
      INITIAL_METRICS_FACET_DEMAND_OWNER,
      {
        type: 'set-visible-keys',
        kind: 'metric',
        schemaKey: facetSchemaKey(metricKeys),
        schemaRevision: 0,
        keys: metricKeys.slice(24),
      },
      'reset-a',
    )
    const reordered = [metricKeys[29], ...metricKeys.slice(0, 29)]

    expect(resolveMetricsFacetDemand(
      owner,
      'reset-a',
      reordered,
      categoricalKeys,
    ).metric.visibleKeys).toEqual(reordered.slice(0, 24))
  })

  it('does not resurrect a batch when a prior schema identity returns', () => {
    const owner = updateMetricsFacetDemandOwner(
      INITIAL_METRICS_FACET_DEMAND_OWNER,
      {
        type: 'set-visible-keys',
        kind: 'metric',
        schemaKey: facetSchemaKey(metricKeys),
        schemaRevision: 0,
        keys: metricKeys.slice(24),
      },
      'reset-a',
    )

    expect(resolveMetricsFacetDemand(
      owner,
      'reset-a',
      metricKeys,
      categoricalKeys,
      { metric: 2, categorical: 0 },
    ).metric.visibleKeys).toEqual(metricKeys.slice(0, 24))
  })
})
