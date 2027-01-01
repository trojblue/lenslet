import { describe, expect, it } from 'vitest'
import {
  clamp,
  clamp01,
  computeHistogramFromValues,
  formatInputValue,
  formatHistogramBounds,
  formatHistogramValue,
  histogramBarHeights,
  normalizeRange,
  parseNumberInput,
  resolveRangeDraft,
} from '../histogram'

describe('metrics histogram model utilities', () => {
  it('returns null histogram for empty values', () => {
    expect(computeHistogramFromValues([], 40)).toBeNull()
  })

  it('keeps a constant domain intact for the population and overlays', () => {
    const histogram = computeHistogramFromValues([7, 7, 7], 4)

    expect(histogram).toEqual({ min: 7, max: 7, count: 3, bins: [3, 0, 0, 0] })
    expect(computeHistogramFromValues([6, 8], 4, histogram ?? undefined))
      .toEqual({ min: 7, max: 7, count: 2, bins: [2, 0, 0, 0] })
  })

  it('keeps isolated, very large and very small finite values in visible bins', () => {
    expect(computeHistogramFromValues([1.7e18], 4)?.bins).toEqual([1, 0, 0, 0])
    expect(computeHistogramFromValues([-1e308, 0, 1e308], 4)?.bins).toEqual([1, 0, 1, 1])
    expect(computeHistogramFromValues([0, 1e-313, 2e-313], 4)?.bins).toEqual([1, 0, 1, 1])
  })

  it('reuses base histogram domain for secondary histograms', () => {
    const population = computeHistogramFromValues([0, 10], 5)
    const filtered = computeHistogramFromValues([10], 5, population ?? undefined)

    expect(population?.bins).toEqual([1, 0, 0, 0, 1])
    expect(filtered).not.toBeNull()
    expect(filtered?.min).toBe(0)
    expect(filtered?.max).toBe(10)
    expect(filtered?.bins).toEqual([0, 0, 0, 0, 1])
  })

  it('keeps secondary histogram bars on the population vertical scale', () => {
    expect(histogramBarHeights([0, 5, 10], 20)).toEqual([0, 25, 50])
    expect(histogramBarHeights([0, 1, 1000], 1000)).toEqual([0, 1.5, 100])
  })

  it('preserves the applied range on an incomplete or reversed edit and accepts a corrected pair', () => {
    const current = { min: 2, max: 5 }
    const min = { value: '7', badInput: false }
    const max = { value: '9', badInput: false }
    expect(resolveRangeDraft({ min: { value: '', badInput: true } }, current))
      .toEqual({ range: current, error: 'min' })
    expect(resolveRangeDraft({ min }, current)).toEqual({ range: current, error: 'order' })
    expect(resolveRangeDraft({ min, max }, current)).toEqual({ range: { min: 7, max: 9 } })
    expect(resolveRangeDraft({ min: { value: '', badInput: false } }, current))
      .toEqual({ range: { max: 5 } })
  })

  it('normalizes ranges regardless of drag direction', () => {
    expect(normalizeRange(8, 2)).toEqual({ min: 2, max: 8 })
    expect(normalizeRange(-4, 3)).toEqual({ min: -4, max: 3 })
  })

  it('preserves explicit bounds even when the range covers every value or matches none', () => {
    const domain = { min: 0, max: 1 }
    const bound = (value: string) => ({ value, badInput: false })
    // Setting the whole domain still excludes records with a missing metric.
    expect(resolveRangeDraft({ min: bound('0') }, domain)).toEqual({ range: domain })
    expect(resolveRangeDraft({ min: bound('0') }, null)).toStrictEqual({ range: { min: 0 } })
    expect(resolveRangeDraft({ max: bound('3e-1') }, null)).toStrictEqual({ range: { max: 0.3 } })
    expect(resolveRangeDraft({ min: bound('2'), max: bound('3') }, domain))
      .toEqual({ range: { min: 2, max: 3 } })
    expect(resolveRangeDraft({ min: bound('-4'), max: bound('5') }, domain))
      .toEqual({ range: { min: -4, max: 5 } })
    expect(resolveRangeDraft({ min: bound(''), max: bound('') }, domain)).toEqual({ range: null })
    expect(resolveRangeDraft({ max: bound('') }, { max: 0.3 })).toEqual({ range: null })
  })

  it('shows distinct bounds even when the compact labels would coincide', () => {
    expect(formatHistogramBounds({ min: 1.9141123275e-7, max: 0.999999999 }))
      .toEqual(['1.915e-7', '0.9999'])
    expect(formatHistogramBounds({ min: -0.999999999, max: -1.9141123275e-7 }))
      .toEqual(['-0.9999', '-1.915e-7'])
    expect(formatHistogramBounds({ min: 1e-8, max: 2e-8 })).toEqual(['1e-8', '2e-8'])
    expect(formatHistogramBounds({ min: 0.00000630028, max: 0.99999999 })).toEqual(['6.301e-6', '0.9999'])
    expect(formatHistogramBounds({ min: -0.99999999, max: -0.00000630028 })).toEqual(['-0.9999', '-6.301e-6'])
    expect(formatHistogramBounds({ min: 1732300000000, max: 1732300000002 }))
      .toEqual(['1732300000000', '1732300000002'])
  })

  it('uses enough inward digits for narrow score previews and rounds singleton labels', () => {
    const min = 0.7057091952398952
    const max = 0.7359379967027408
    expect(formatHistogramBounds({ min, max })).toEqual(['0.70571', '0.73593'])
    expect(formatHistogramBounds({ min: -max, max: -min })).toEqual(['-0.73593', '-0.70571'])
    expect(formatHistogramBounds({ min, max: min })).toEqual(['0.7057092', '0.7057092'])
  })

  it('keeps displayed values within their domain and resolves nearby points on the same plot', () => {
    const min = 0.1019915391993
    const max = 0.1019919011993
    const domain = { min, max }
    const labels = Array.from({ length: 301 }, (_, index) =>
      Number(formatHistogramValue(min + index * (max - min) / 300, domain)))
    expect(new Set(labels).size).toBe(labels.length)
    expect(Math.min(...labels)).toBeGreaterThanOrEqual(min)
    expect(Math.max(...labels)).toBeLessThanOrEqual(max)
    expect(formatHistogramValue(0, { min: 0, max: 1 })).toBe('0')
    for (const [min, max] of [
      [0, Number.MIN_VALUE], [1, 1 + Number.EPSILON], [-Number.MAX_VALUE, Number.MAX_VALUE],
    ]) {
      const bounds = { min, max }
      const low = Number(formatHistogramValue(min, bounds))
      const high = Number(formatHistogramValue(max, bounds))
      expect(low).toBeGreaterThanOrEqual(min)
      expect(high).toBeLessThanOrEqual(max)
      expect(low).toBeLessThan(high)
    }
  })

  it('formats and parses numeric input fields', () => {
    expect(formatInputValue(1e-6)).toBe('0.000001')
    expect(parseNumberInput(formatInputValue(1.234e-9)).value).toBe(1.234e-9)
    expect(formatInputValue(12.5)).toBe('12.5')
    expect(parseNumberInput('')).toEqual({ value: null, valid: true })
    expect(parseNumberInput('  9.5 ')).toEqual({ value: 9.5, valid: true })
    expect(parseNumberInput('not-a-number')).toEqual({ value: null, valid: false })
    expect(parseNumberInput('Infinity')).toEqual({ value: null, valid: false })
  })

  it('clamps values to the requested interval', () => {
    expect(clamp(-3, 0, 5)).toBe(0)
    expect(clamp(7, 0, 5)).toBe(5)
    expect(clamp(3, 0, 5)).toBe(3)
    expect(clamp01(-0.2)).toBe(0)
    expect(clamp01(0.6)).toBe(0.6)
    expect(clamp01(1.2)).toBe(1)
  })
})
