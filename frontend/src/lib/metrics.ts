import type { MetricBounds } from './types'

export const DERIVED_METRIC_PREFIX = '@derived/'

export function isDerivedMetricKey(key: string | null | undefined): boolean {
  return typeof key === 'string'
    && key.startsWith(DERIVED_METRIC_PREFIX)
    && key.length > DERIVED_METRIC_PREFIX.length
}

export function finiteMetricValue(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

// Omission is an open bound. Never widen a malformed predicate by silently
// dropping an endpoint, or substitute the current folder's observed extrema.
export function normalizeMetricBounds(min: unknown, max: unknown): MetricBounds | null {
  if (min !== undefined && (typeof min !== 'number' || !Number.isFinite(min))) return null
  if (max !== undefined && (typeof max !== 'number' || !Number.isFinite(max))) return null
  if (min === undefined) return max === undefined ? null : { max }
  if (max === undefined) return { min }
  return min <= max ? { min, max } : null
}

export function withinMetricBounds(value: number, { min, max }: MetricBounds): boolean {
  return (min === undefined || value >= min) && (max === undefined || value <= max)
}

// A dataset column can be named "__proto__" or "constructor". Keep every
// column as an ordinary own property, including through incremental updates.
export function createFieldRecord<T>(...sources: (Record<string, T> | undefined)[]): Record<string, T> {
  return Object.assign(Object.create(null), ...sources)
}
