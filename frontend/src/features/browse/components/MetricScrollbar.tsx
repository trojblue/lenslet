import React, { useEffect, useMemo, useState } from 'react'
import type { BrowseItemPayload } from '../../../lib/types'
import { finiteMetricValue } from '../../../lib/metrics'
import { usePrepaintEffect } from '../../metrics/model/facetPresentation'
import {
  clamp01,
  describeHistogramDomain,
  formatHistogramValue,
  formatInputValue,
  histogramBarIndex,
  histogramValueAt,
} from '../../metrics/model/histogram'
import {
  computeMetricRailHistogram,
  type MetricRailHistogram,
  type MetricRailState,
  metricRailProgressFromValue,
  metricRailStopForKey,
  metricValueAtProgress,
  metricValueFromRailProgress,
} from '../model/metricRail'

const BIN_COUNT = 48
const QUANTILES = [0.1, 0.24, 0.5, 0.74, 0.9]

export interface MetricRailSettings {
  metricKey: string
  metricLabel?: string
  sortDir: 'asc' | 'desc'
  state?: MetricRailState
  histogramOverride?: MetricRailHistogram | null
  populationComplete?: boolean
  onJumpToMetricValue: (value: number) => void
  onRetry?: () => void
}

interface Viewport {
  items: BrowseItemPayload[]
  scrollRef: React.RefObject<HTMLDivElement>
  currentIndex?: number
}

type MetricRailSlotProps = Viewport & {
  settings?: MetricRailSettings
  disabled: boolean
}

// Keep the gutter and scrollbar mounted with their grid during query transitions.
export default function MetricRailSlot({ settings, disabled, ...viewport }: MetricRailSlotProps) {
  return (
    <div
      className={`metric-rail-slot${settings ? '' : ' is-inactive'}${disabled ? ' is-inert' : ''}`}
      data-metric-rail-slot
      data-metric-rail-active={!!settings}
      data-metric-rail-interaction-disabled={disabled}
      aria-hidden={!settings}
      aria-busy={disabled || undefined}
      aria-disabled={disabled || undefined}
      ref={(element) => element?.toggleAttribute('inert', disabled)}
    >
      {settings
        ? <MetricScrollbar {...settings} {...viewport} />
        : <div className="metric-rail-placeholder" aria-hidden="true" />}
    </div>
  )
}

function MetricScrollbar({
  items,
  metricKey,
  metricLabel,
  scrollRef,
  sortDir,
  currentIndex,
  state = 'ready',
  histogramOverride = null,
  populationComplete = true,
  onJumpToMetricValue,
  onRetry,
}: MetricRailSettings & Viewport) {
  const { orderedValues, numericValues } = useMemo(() => {
    const ordered: Array<number | null> = []
    const numeric: number[] = []
    for (const it of items) {
      const value = finiteMetricValue(it.metrics?.[metricKey])
      ordered.push(value)
      if (value != null) numeric.push(value)
    }
    return { orderedValues: ordered, numericValues: numeric }
  }, [items, metricKey])
  const loadedHistogram = useMemo(() => (
    computeMetricRailHistogram(numericValues, BIN_COUNT)
  ), [numericValues])
  const histogram = histogramOverride ?? loadedHistogram
  const quantiles = useMemo(
    () => histogram ? computeHistogramQuantiles(histogram, QUANTILES) : [],
    [histogram],
  )

  const [scrollProgress, setScrollProgress] = useState(0)
  const [hoverProgress, setHoverProgress] = useState<number | null>(null)
  const [previewIndex, setPreviewIndex] = useState<number | null>(null)
  // A keyboard step visits the next distinct value in gallery order.
  // This avoids landing in gaps or skipping tightly clustered scores.
  const stops = useMemo(
    () => populationComplete ? Array.from(new Set(numericValues)) : [],
    [numericValues, populationComplete],
  )

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return

    const update = () => {
      const max = Math.max(1, el.scrollHeight - el.clientHeight)
      const next = clamp01(max > 0 ? el.scrollTop / max : 0)
      setScrollProgress(next)
    }

    update()
    el.addEventListener('scroll', update, { passive: true })
    window.addEventListener('resize', update)
    return () => {
      el.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
    }
  }, [scrollRef, items.length])

  usePrepaintEffect(() => {
    setHoverProgress(null)
    setPreviewIndex(null)
  }, [metricKey, sortDir, items.length, state])

  const domain = histogram ? { min: histogram.min, max: histogram.max } : null
  const leadingValue = currentIndex == null ? null : orderedValues[currentIndex]
  const scrollValue = leadingValue ?? metricValueAtProgress(orderedValues, scrollProgress)
  const currentStop = useMemo(
    () => scrollValue == null ? 0 : Math.max(0, stops.indexOf(scrollValue)),
    [stops, scrollValue],
  )

  const label = metricLabel ?? metricKey
  if (state !== 'ready' || !histogram || !domain) {
    return (
      <div
        className="relative h-full w-full flex items-center justify-center rounded bg-surface-inset border border-border/60"
        data-metric-rail={metricKey}
        data-metric-rail-state={state}
        aria-busy={state === 'pending' || undefined}
      >
        {state === 'error' && onRetry ? (
          <button
            type="button"
            className="btn btn-ghost h-full w-full min-w-0 px-0 text-danger"
            aria-label={`Retry ${label} metric distribution`}
            title={`Retry ${label} metric distribution`}
            onClick={onRetry}
          >
            !
          </button>
        ) : (
          <span
            className="text-[10px] text-muted"
            aria-label={state === 'empty'
              ? `No finite values for ${label} metric distribution`
              : `Loading ${label} metric distribution`}
          >
            {state === 'empty' ? '—' : ''}
          </span>
        )}
      </div>
    )
  }
  const railDomain = domain

  const preview = previewIndex == null ? null : stops[previewIndex]
  const hoverValue = preview ?? (hoverProgress == null ? null : metricValueFromRailProgress(hoverProgress, domain, sortDir))
  const hoverY = preview != null
    ? progressToY(metricRailProgressFromValue(preview, domain, sortDir))
    : hoverProgress != null ? progressToY(hoverProgress) : null
  const isDesc = sortDir === 'desc'
  const jumpEnabled = stops.length > 0
  const railClassName = `w-full h-full rounded bg-surface-inset border border-border/60 ${
    jumpEnabled ? 'cursor-crosshair touch-none peer-focus-visible:outline-2 peer-focus-visible:outline-accent-hover' : 'cursor-default'
  }`
  const scrollY = scrollValue == null
    ? progressToY(scrollProgress)
    : progressToY(metricRailProgressFromValue(scrollValue, railDomain, sortDir))

  function readPointer(event: React.PointerEvent<SVGSVGElement>) {
    const rect = event.currentTarget.getBoundingClientRect()
    if (!event.isPrimary || rect.height <= 0) return
    const progress = clamp01((event.clientY - rect.top) / rect.height)
    setHoverProgress(progress)
    if (jumpEnabled && event.currentTarget.hasPointerCapture(event.pointerId)) {
      onJumpToMetricValue(metricValueFromRailProgress(progress, railDomain, sortDir))
    }
  }

  function releasePointer(event: React.PointerEvent<SVGSVGElement>) {
    if (!event.isPrimary) return
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    if (event.type === 'pointercancel' || event.pointerType !== 'mouse') setHoverProgress(null)
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const next = metricRailStopForKey(event.key, previewIndex ?? currentStop, stops.length)
    if (next != null) {
      event.preventDefault()
      setPreviewIndex(next)
    } else if (event.key === 'Escape' && previewIndex != null) {
      event.preventDefault()
      setPreviewIndex(null)
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      if (!event.repeat) onJumpToMetricValue(preview ?? stops[currentStop])
    }
  }

  return (
    <div
      className="relative h-full w-full flex items-stretch pointer-events-auto"
      data-metric-rail={metricKey}
      data-metric-rail-state="ready"
      data-metric-rail-count={histogram.count}
      data-metric-rail-min={histogram.min}
      data-metric-rail-max={histogram.max}
      data-metric-rail-bins={histogram.bins.join(',')}
      data-metric-rail-quantiles={quantiles.join(',')}
    >
      {jumpEnabled && (
        <input
          type="range"
          className="peer pointer-events-none absolute inset-0 m-0 h-full w-full opacity-0 [writing-mode:vertical-lr]"
          dir="ltr"
          min={0}
          max={stops.length - 1}
          value={previewIndex ?? currentStop}
          aria-orientation="vertical"
          aria-label={`Jump by ${label}`}
          aria-valuetext={String(preview ?? stops[currentStop])}
          aria-description="Use the arrow keys to preview a value. Press Enter to jump to the image."
          onFocus={() => setPreviewIndex(currentStop)}
          onBlur={() => setPreviewIndex(null)}
          onChange={event => setPreviewIndex(event.currentTarget.valueAsNumber)}
          onKeyDown={handleKeyDown}
        />
      )}
      <svg
        viewBox="0 0 10 100"
        preserveAspectRatio="none"
        className={railClassName}
        role="img"
        // Keep Chromium from redirecting touch to the nearby grid. The
        // native range remains the rail's only keyboard stop.
        tabIndex={jumpEnabled ? -1 : undefined}
        aria-label={`${label} metric distribution rail ${describeHistogramDomain(domain)}`}
        onPointerDown={(e) => {
          if (!jumpEnabled || !e.isPrimary || e.button !== 0) return
          e.preventDefault()
          e.currentTarget.setPointerCapture(e.pointerId)
          readPointer(e)
        }}
        onPointerMove={readPointer}
        onPointerUp={releasePointer}
        onPointerCancel={releasePointer}
        onPointerLeave={() => setHoverProgress(null)}
      >
        <title>{jumpEnabled ? label : `${label} backend summary`}</title>
        {renderScrollbarBars(histogram, 'var(--border-strong)', { flip: isDesc })}
        {renderQuantileTicks(quantiles, railDomain, { sortDir, color: 'var(--muted)' })}
        {renderLine(scrollY, { color: 'var(--highlight)', strokeWidth: 0.8 })}
        {hoverY != null && renderLine(hoverY, { color: 'var(--text-secondary)', strokeWidth: 0.6, dashed: true })}
      </svg>
      {hoverValue != null && hoverY != null && (
        <div
          className="pointer-events-none absolute right-full mr-2 px-1.5 py-0.5 rounded border border-border bg-surface text-[11px] text-text tabular-nums whitespace-nowrap shadow"
          style={{ top: `${hoverY}%`, transform: 'translateY(-50%)' }}
        >
          <span aria-hidden="true">
            {preview == null ? formatHistogramValue(hoverValue, domain) : formatInputValue(preview)}
            {preview != null && <kbd className="ml-2 text-muted">Enter</kbd>}
          </span>
          {preview == null && <span className="sr-only">{hoverValue}</span>}
        </div>
      )}
    </div>
  )
}

function computeHistogramQuantiles(
  histogram: MetricRailHistogram,
  quantiles: readonly number[],
): number[] {
  const total = histogram.bins.reduce((sum, count) => sum + count, 0)
  if (!total || !histogram.bins.length) return []
  return quantiles.map((quantile) => {
    const target = clamp01(quantile) * Math.max(0, total - 1)
    let cumulative = 0
    for (let index = 0; index < histogram.bins.length; index += 1) {
      cumulative += histogram.bins[index]
      if (cumulative > target) return histogramValueAt((index + 0.5) / histogram.bins.length, histogram)
    }
    return histogram.max
  })
}

function renderScrollbarBars(histogram: MetricRailHistogram, color: string, options?: { flip?: boolean }) {
  const { bins } = histogram
  const max = Math.max(1, ...bins)
  const binH = 100 / bins.length
  const height = Math.max(0.2, binH - 0.2)
  const flip = options?.flip ?? false
  return bins.map((count, i) => {
    if (!count) return null
    const width = Math.max(0.8, (count / max) * 10)
    const index = histogramBarIndex(histogram, i)
    const y = (flip ? bins.length - 1 - index : index) * binH
    return (
      <rect
        key={`sb-${i}`}
        x={10 - width}
        y={y + (binH - height) / 2}
        width={width}
        height={height}
        fill={color}
        opacity={0.9}
      />
    )
  })
}

function renderQuantileTicks(
  values: number[],
  domain: { min: number; max: number },
  options?: { sortDir?: 'asc' | 'desc'; color?: string }
) {
  const sortDir = options?.sortDir ?? 'asc'
  const color = options?.color ?? 'currentColor'
  return values.map((value, idx) => {
    const y = progressToY(metricRailProgressFromValue(value, domain, sortDir))
    const isMedian = idx === 2
    return (
      <line
        key={`qt-${idx}-${value}`}
        x1={0}
        y1={y}
        x2={10}
        y2={y}
        stroke={color}
        strokeWidth={isMedian ? 0.8 : 0.5}
        opacity={isMedian ? 0.9 : 0.6}
        vectorEffect="non-scaling-stroke"
      />
    )
  })
}

function renderLine(y: number, options: { color: string; strokeWidth?: number; dashed?: boolean }) {
  return (
    <line
      x1={0}
      y1={y}
      x2={10}
      y2={y}
      stroke={options.color}
      strokeWidth={options.strokeWidth ?? 0.6}
      strokeDasharray={options.dashed ? '1.2 1.2' : undefined}
      opacity={0.95}
      vectorEffect="non-scaling-stroke"
    />
  )
}

function progressToY(progress: number): number {
  return clamp01(progress) * 100
}
