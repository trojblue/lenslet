import { normalizeMetricBounds } from '../../../lib/metrics'
import { roundedMetricValue } from '../../../lib/metricDisplay'
import type { MetricBounds } from '../../../lib/types'
import { formatMetricNumber } from '../../../lib/util'

export type Range = { min: number; max: number }

export interface Histogram {
  bins: number[]
  min: number
  max: number
  count: number
}

export function computeHistogramFromValues(values: readonly number[], bins: number, base?: Histogram): Histogram | null {
  if (!values.length) return null
  let min = base?.min ?? values[0]
  let max = base?.max ?? values[0]
  if (!base) {
    for (const value of values) {
      min = Math.min(min, value)
      max = Math.max(max, value)
    }
  }
  const counts = new Array(bins).fill(0)
  const scale = bins / (max - min)
  for (const value of values) counts[histogramBin(value, min, max, bins, scale)]++
  return { bins: counts, min, max, count: values.length }
}

export function histogramBin(value: number, min: number, max: number, bins: number, scale = bins / (max - min)) {
  if (min === max || value <= min) return 0
  if (value >= max) return bins - 1
  const position = Number.isFinite(scale) && scale > 0
    ? (value - min) * scale : histogramPosition(value, min, max) * bins
  return clamp(Math.floor(position), 0, bins - 1)
}

export function histogramPosition(value: number, min: number, max: number): number {
  if (min === max) return 0.5
  if (value <= min) return 0
  if (value >= max) return 1
  const span = max - min
  // Opposite finite endpoints can still be more than MAX_VALUE apart.
  return Number.isFinite(span)
    ? (value - min) / span
    : (value / 2 - min / 2) / (max / 2 - min / 2)
}

// A constant distribution uses the first bin in storage. Draw its only
// bar at the same midpoint as the selection and cursor markers.
export function histogramBarIndex({ min, max, bins }: Histogram, index: number): number {
  return min === max ? (bins.length - 1) / 2 : index
}

export function histogramValueAt(position: number, { min, max }: Range): number {
  if (position <= 0) return min
  if (position >= 1) return max
  const span = max - min
  return Number.isFinite(span) ? min + span * position : (1 - position) * min + position * max
}

export function histogramBarHeights(bins: number[], scaleMax: number): number[] {
  const denominator = Math.max(1, scaleMax)
  // A single result must still occupy a pixel in the shortest (70px) plot.
  return bins.map((count) => count ? Math.max(1.5, (count / denominator) * 100) : 0)
}

export function normalizeRange(a: number, b: number): Range {
  return a < b ? { min: a, max: b } : { min: b, max: a }
}

// A rounded tick or cursor value must stay on the plot and move by at
// most one pixel on a 1000px axis.
function fitsHistogramLabel(value: number, rounded: number, { min, max }: Range): boolean {
  return rounded >= min && rounded <= max && Math.abs(rounded - value) <= max / 1000 - min / 1000
}

export function formatHistogramBounds(domain: Range): [string, string] {
  const { min, max } = domain
  function endpoint(value: number, inward: (n: number) => number) {
    const label = formatHistogramValue(value, domain)
    if (label.length <= 8 || min === max || Number.isInteger(value)) return label
    // Rounding to nearest can put an axis label outside its domain for
    // many digits in a row. Round towards the plot, adding precision only
    // as needed for a narrow range.
    const [mantissa, exponent] = value.toExponential().split('e')
    for (let places = 3; places < 16; places++) {
      const coefficient = inward(Number(mantissa) * 10 ** places)
      const rounded = Number(`${coefficient}e${Number(exponent) - places}`)
      if (!fitsHistogramLabel(value, rounded, domain)) continue
      // Leave room for the sample count between both endpoints.
      const compact = formatInputValue(rounded, 8)
      return compact.length < label.length ? compact : label
    }
    return label
  }
  return [endpoint(min, Math.ceil), endpoint(max, Math.floor)]
}

export function describeHistogramDomain({ min, max }: Range): string {
  return min === max ? `at ${min}` : `from ${min} to ${max}`
}

export function formatHistogramValue(value: number, domain: Range): string {
  const { min, max } = domain
  if (min === max || value < min || value > max) return formatInputValue(roundedMetricValue(value))
  const [fraction, exponent] = formatMetricNumber(value).split('e')
  const compact = exponent == null ? String(Number(fraction)) : `${Number(fraction)}e${Number(exponent)}`
  if (fitsHistogramLabel(value, Number(compact), domain)) return compact
  for (let digits = 4; digits <= 16; digits++) {
    const rounded = Number(value.toPrecision(digits))
    if (fitsHistogramLabel(value, rounded, domain)) return formatInputValue(rounded)
  }
  return formatInputValue(value)
}

export function formatInputValue(value: number, decimalLimit = 19): string {
  if (!Number.isFinite(value)) return ''
  const decimal = String(value).replace('e+', 'e')
  if (decimal.length <= decimalLimit) return decimal
  const scientific = value.toExponential().replace('e+', 'e')
  return scientific.length < decimal.length ? scientific : decimal
}

export function parseNumberInput(raw: string): { value: number | null; valid: boolean } {
  const trimmed = raw.trim()
  if (!trimmed) return { value: null, valid: true }
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed)) return { value: null, valid: false }
  return { value: parsed, valid: true }
}

type BoundDraft = { value: string; badInput: boolean }
export type RangeDraft = Partial<Record<keyof Range, BoundDraft>>

export function resolveRangeDraft(
  draft: RangeDraft,
  current: MetricBounds | null,
): { range: MetricBounds | null; error?: 'min' | 'max' | 'order' } {
  const min = parseNumberInput(draft.min?.value ?? String(current?.min ?? ''))
  const max = parseNumberInput(draft.max?.value ?? String(current?.max ?? ''))
  // Native number fields also report an empty value for incomplete input
  // such as "-" or "2e". Only a deliberate deletion clears a bound.
  if (draft.min?.badInput || !min.valid) return { range: current, error: 'min' }
  if (draft.max?.badInput || !max.valid) return { range: current, error: 'max' }
  if (min.value == null && max.value == null) return { range: null }
  const range = normalizeMetricBounds(min.value ?? undefined, max.value ?? undefined)
  return range ? { range } : { range: current, error: 'order' }
}

export function clamp(value: number, min: number, max: number): number {
  if (value < min) return min
  if (value > max) return max
  return value
}

export function clamp01(v: number): number {
  if (v < 0) return 0
  if (v > 1) return 1
  return v
}
