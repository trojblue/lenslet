import type { MetricDisplayNames } from './types'

export function getMetricDisplayName(
  key: string,
  displayNames?: MetricDisplayNames | null,
): string {
  if (!displayNames || !Object.prototype.hasOwnProperty.call(displayNames, key)) return key
  const label = displayNames[key]
  return typeof label === 'string' ? label.trim() || key : key
}
