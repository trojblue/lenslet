import { finiteMetricValue } from '../../../lib/metrics'
import type { BrowseItemPayload } from '../../../lib/types'
import {
  clamp01,
  computeHistogramFromValues,
  formatInputValue,
  histogramPosition,
  histogramValueAt,
  type Histogram,
  type Range,
} from '../../metrics/model/histogram'

export type MetricRailHistogram = Histogram

export type MetricRailState = 'pending' | 'ready' | 'empty' | 'error'

// Use one precision across a sorted run. If scores are tightly clustered,
// keep four significant figures within the spread, up to full precision.
export function galleryScorePrecision(domain?: Range | null): number {
  if (!domain || domain.max <= domain.min) return 6
  const magnitude = Math.max(Math.abs(domain.min), Math.abs(domain.max))
  const digits = Math.ceil(Math.log10(magnitude) - Math.log10(domain.max - domain.min)) + 4
  return Math.min(17, Math.max(6, digits))
}

export function formatGalleryScore(value: number, digits: number): string {
  const rounded = Number(value.toPrecision(digits))
  if (value === rounded || !Number.isFinite(rounded) || Number.isSafeInteger(value)) {
    return formatInputValue(value, 9)
  }
  return `≈${formatInputValue(rounded, 9)}`
}

export type MetricRailPresentation = {
  state: MetricRailState
  histogram: MetricRailHistogram | null
}

type SortDirection = 'asc' | 'desc'

// Browsers disagree about the direction of arrows, page keys and even Home
// on vertical range inputs. Follow the physical order of the gallery.
export function metricRailStopForKey(key: string, index: number, count: number): number | null {
  if (!count) return null
  const page = Math.max(1, Math.round(count / 10))
  switch (key) {
    case 'Home': return 0
    case 'End': return count - 1
    case 'ArrowUp':
    case 'ArrowLeft': return Math.max(0, index - 1)
    case 'ArrowDown':
    case 'ArrowRight': return Math.min(count - 1, index + 1)
    case 'PageUp': return Math.max(0, index - page)
    case 'PageDown': return Math.min(count - 1, index + page)
    default: return null
  }
}

export function computeMetricRailHistogram(
  values: readonly number[],
  binCount: number,
): MetricRailHistogram | null {
  return computeHistogramFromValues(values, Math.max(1, Math.trunc(binCount)))
}

export function resolveMetricRailPresentation({
  active,
  localComplete,
  localHistogram,
  facetHistogram,
  facetState,
}: {
  active: boolean
  localComplete: boolean
  localHistogram: MetricRailHistogram | null
  facetHistogram: MetricRailHistogram | null
  facetState: 'pending' | 'settled' | 'error'
}): MetricRailPresentation {
  if (!active) return { state: 'empty', histogram: null }
  if (facetHistogram) return { state: 'ready', histogram: facetHistogram }
  if (localComplete) {
    return localHistogram
      ? { state: 'ready', histogram: localHistogram }
      : { state: 'empty', histogram: null }
  }
  if (facetState === 'error') return { state: 'error', histogram: null }
  if (facetState === 'settled') return { state: 'empty', histogram: null }
  return { state: 'pending', histogram: null }
}

export function metricRailProgressFromValue(
  value: number,
  domain: Range,
  sortDir: SortDirection,
): number {
  const t = histogramPosition(value, domain.min, domain.max)
  return sortDir === 'desc' ? 1 - t : t
}

export function metricValueFromRailProgress(
  progress: number,
  domain: Range,
  sortDir: SortDirection,
): number {
  return histogramValueAt(sortDir === 'desc' ? 1 - progress : progress, domain)
}

export function closestMetricPathForValue(
  items: readonly BrowseItemPayload[],
  metricKey: string,
  targetValue: number,
): string | null {
  const target = finiteMetricValue(targetValue)
  if (target == null) return null

  let bestPath: string | null = null
  let bestDistance = Number.POSITIVE_INFINITY
  for (const item of items) {
    const value = finiteMetricValue(item.metrics?.[metricKey])
    if (value == null) continue
    const distance = Math.abs(value - target)
    if (distance >= bestDistance) continue
    bestDistance = distance
    bestPath = item.path
  }
  return bestPath
}

export function metricValueAtProgress(
  values: readonly (number | null)[],
  progress: number,
): number | null {
  if (!values.length) return null
  const idx = Math.round(clamp01(progress) * (values.length - 1))
  const direct = values[idx]
  if (direct != null) return direct
  for (let offset = 1; offset < values.length; offset += 1) {
    const up = idx - offset
    if (up >= 0 && values[up] != null) return values[up] as number
    const down = idx + offset
    if (down < values.length && values[down] != null) return values[down] as number
  }
  return null
}
