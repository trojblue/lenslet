import { describe, expect, it } from 'vitest'
import { getMetricDisplayName } from '../metricDisplay'
import { formatMetricNumber } from '../util'

describe('getMetricDisplayName', () => {
  it('treats names shared with object properties as ordinary dataset columns', () => {
    const names = Object.fromEntries([['constructor', '  Camera  '], ['toString', '  ']])
    for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(getMetricDisplayName(key, {})).toBe(key)
    }
    expect(getMetricDisplayName('constructor', names)).toBe('Camera')
    expect(getMetricDisplayName('toString', names)).toBe('toString')
  })
})

describe('formatMetricNumber', () => {
  it('formats metric values with stable threshold precision', () => {
    expect(formatMetricNumber(null)).toBe('–')
    expect(formatMetricNumber(Number.NaN)).toBe('–')
    expect(formatMetricNumber(Number.POSITIVE_INFINITY)).toBe('–')
    expect(formatMetricNumber(Number.NEGATIVE_INFINITY)).toBe('–')
    expect(formatMetricNumber(1234.56)).toBe('1235')
    expect(formatMetricNumber(12.3456)).toBe('12.35')
    expect(formatMetricNumber(1.23456)).toBe('1.235')
    expect(formatMetricNumber(1e-8)).toBe('1.00e-8')
    expect(formatMetricNumber(-1e-8)).toBe('-1.00e-8')
    expect(formatMetricNumber(2.72e11)).toBe('2.72e+11')
  })
})
