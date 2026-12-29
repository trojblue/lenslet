import { describe, expect, it } from 'vitest'
import { metricSortKeys, normalizeSortSpec, sameSort, sortFromTerms, sortIdentity, sortsByRating, sortTerms } from '../sort'
import type { SortTerm } from '../types'

const stars = { kind: 'builtin', key: 'rating', dir: 'desc' } as const
const metric = { kind: 'metric', key: 'rating', dir: 'asc' } as const
const noise = { kind: 'metric', key: 'noise', dir: 'desc' } as const
const score = { kind: 'metric', key: '@derived/score', dir: 'desc' } as const

describe('gallery sort terms', () => {
  it('reports ordered metric dependencies and star rating at any priority', () => {
    const order = { ...noise, thenBy: [stars, metric, score] }
    expect(metricSortKeys(order)).toEqual(['noise', 'rating', '@derived/score'])
    expect(sortsByRating(order)).toBe(true)
    expect(sortsByRating({ ...noise, thenBy: [metric] })).toBe(false)
    expect(sortsByRating(stars)).toBe(true)
    expect(metricSortKeys(stars)).toEqual([])
  })

  it('distinguishes star rating from a numeric field with the same name', () => {
    const terms = [stars, noise, score, metric]
    const order = { ...stars, thenBy: [noise, score, metric] }
    expect(sortFromTerms(terms)).toStrictEqual(order)
    expect(sortTerms(order)).toStrictEqual(terms)
    expect(sameSort(order, { ...stars, thenBy: [noise, score, { dir: 'asc', key: 'rating', kind: 'metric' }] })).toBe(true)
    expect(sameSort(order, { ...stars, thenBy: [score, noise, metric] })).toBe(false)
    expect(sameSort(order, { ...stars, thenBy: [noise, score, { ...metric, dir: 'desc' }] })).toBe(false)
    expect(sameSort(order, stars)).toBe(false)
    const one = { ...noise, key: 'rating:asc,metric:noise' }
    expect(sortIdentity(one)).not.toBe(sortIdentity({ ...metric, thenBy: [noise] }))
  })

  it('keeps every standalone choice and omits thenBy for a single field', () => {
    const fields: SortTerm[] = [metric, { ...stars, key: 'added' }, { ...stars, key: 'random' },
      { ...stars, key: 'name' }, { ...stars, key: 'row' }, stars]
    for (const field of fields) expect(sortFromTerms([field])).toStrictEqual(field)
    expect(normalizeSortSpec({ ...metric, key: ' rating ' })).toEqual(metric)
  })

  it('rejects a broken order in full before applying or saving a prefix', () => {
    const table = { ...stars, key: 'row' }
    expect(sortFromTerms([])).toBeNull()
    for (const thenBy of [
      null, {}, 'noise', [], [noise, metric, score, { ...noise, key: 'size' }],
      [null], [table], [{ ...stars, dir: 'asc' }], [noise, noise],
      [{ ...noise, dir: 'down' }], [{ ...noise, dir: undefined }], [{ ...noise, thenBy: [] }],
      [{ ...noise, key: '' }], [{ ...noise, key: ' noise' }], [{ ...noise, extra: 1 }],
    ]) expect(normalizeSortSpec({ ...stars, thenBy })).toBeNull()
    for (const first of [table, { ...metric, key: 'rating ' }, { ...metric, dir: undefined }, { ...stars, extra: 1 }]) {
      expect(normalizeSortSpec({ ...first, thenBy: [noise] })).toBeNull()
    }
  })
})
