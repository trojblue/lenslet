import type { MetricDisplayNames } from './types'

export function getMetricDisplayName(
  key: string,
  displayNames?: MetricDisplayNames | null,
): string {
  if (!displayNames || !Object.prototype.hasOwnProperty.call(displayNames, key)) return key
  const label = displayNames[key]
  return typeof label === 'string' ? label.trim() || key : key
}

// Display only. Values below one millionth use scientific notation, so
// even the smallest measurement stays distinct from a measured zero.
export function roundedMetricValue(value: number): number {
  if (Number.isInteger(value)) return value
  return Number(Math.abs(value) < 1e-6 ? value.toPrecision(6) : value.toFixed(8))
}

export function formatMetricValue(value: number, label = String(roundedMetricValue(value))): string {
  return Number(label) === value ? label : `≈${label}`
}

export function formatMetricBound(value: number, oppositeBound?: number): string {
  const rounded = roundedMetricValue(value)
  // Don't make a narrow interval look like an equality filter.
  if (oppositeBound !== undefined && oppositeBound !== value && roundedMetricValue(oppositeBound) === rounded) {
    return String(value)
  }
  return formatMetricValue(value, String(rounded))
}
