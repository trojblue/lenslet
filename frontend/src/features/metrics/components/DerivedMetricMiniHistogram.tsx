import type { ReactNode } from 'react'
import { describeHistogramDomain, histogramBarIndex, type Histogram } from '../model/histogram'
import type { FacetFieldState } from '../model/facetPresentation'
import HistogramScale from './HistogramScale'

interface DerivedMetricMiniHistogramProps {
  histogram: Histogram | null
  metricKey: string
  label?: string
  state?: FacetFieldState
  emptyLabel?: string
  errorLabel?: ReactNode
}

export default function DerivedMetricMiniHistogram({
  histogram,
  metricKey,
  label = metricKey,
  state = histogram ? 'ready' : 'empty',
  emptyLabel = 'No numeric values',
  errorLabel = 'Could not load values',
}: DerivedMetricMiniHistogramProps): JSX.Element {
  if (state !== 'ready' || !histogram) {
    return (
      <div
        className="flex h-[3.25rem] items-center justify-center gap-1 rounded-sm bg-surface-inset px-2 py-1 text-[11px] text-muted"
        data-derived-metric-histogram={metricKey}
        data-facet-state={state}
        role="status"
      >
        {state === 'pending'
          ? 'Loading values…'
          : state === 'error'
            ? errorLabel
            : emptyLabel}
      </div>
    )
  }

  const bins = histogram.bins
  const width = Math.max(1, bins.length)
  const maxCount = Math.max(1, ...bins)

  return (
    <div
      className="h-[3.25rem] space-y-0.5"
      data-derived-metric-histogram={metricKey}
      data-facet-state="ready"
    >
      <svg
        viewBox={`0 0 ${width} 32`}
        preserveAspectRatio="none"
        className="h-8 w-full rounded-sm bg-surface-inset"
        aria-label={`${label} distribution ${describeHistogramDomain(histogram)}`}
        role="img"
      >
        <line x1="0" y1="31.5" x2={width} y2="31.5" stroke="var(--border-strong)" strokeWidth="0.35" />
        {bins.map((count, index) => {
          if (count === 0) return null
          const height = Math.max(1.5, (count / maxCount) * 29)
          return (
            <rect
              key={`${metricKey}-${index}`}
              x={histogramBarIndex(histogram, index) + 0.15}
              y={31 - height}
              width={0.7}
              height={height}
              fill="var(--accent-hover)"
            />
          )
        })}
      </svg>
      <HistogramScale domain={histogram} count={histogram.count} />
    </div>
  )
}
