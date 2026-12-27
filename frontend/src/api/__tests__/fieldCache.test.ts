import { describe, expect, it } from 'vitest'
import { shareFieldData } from '../fieldCache'

describe('dataset field cache', () => {
  it('keeps unchanged dictionaries and path arrays shared on ordinary refreshes', () => {
    const data = { pages: [{ item_paths: ['/a', '/b'], field_capabilities: { metrics: { score: {} } } }] }
    const refresh = structuredClone(data)
    expect(shareFieldData(data, refresh)).toBe(data)
    const detail = { version: 1, metrics: { score: 0.25 } }
    const next = shareFieldData(detail, { version: 2, metrics: { score: 0.25 } }) as typeof detail
    expect(next.metrics).toBe(detail.metrics)
  })

  it('retains literal categorical, Inspector and derived field names across updates and removals', () => {
    const payload = (value: number) => [
      { categoricals: { ['__proto__']: { values: [{ value: 'test', population_count: value }] } } },
      { metrics: { ['__proto__']: value } },
      { table_fields: { constructor: null, accuracy: value } },
      { table_fields: { ['__proto__']: value } },
      { pages: [{ derived_metric_status: { z_stats: { ['__proto__']: { count: value } } } }] },
    ]
    const before = payload(1)
    for (const [index, expected] of payload(0).entries()) {
      const next = shareFieldData(before[index], expected)
      expect(next).toStrictEqual(expected)
      expect(shareFieldData(next, {})).toEqual({})
    }
  })
})
