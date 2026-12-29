import React, { useCallback, useMemo, useRef, useState } from 'react'
import type { BrowseItemPayload } from '../../../lib/types'
import { useEscapeCancel } from '../../../shared/hooks/useEscapeCancel'
import { finiteMetricValue } from '../../../lib/metrics'
import { formatMetricValue } from '../../../lib/metricDisplay'
import { usePrepaintEffect } from '../../metrics/model/facetPresentation'
import {
  clamp01,
  describeHistogramDomain,
  formatHistogramValue,
  histogramBarIndex,
  histogramValueAt,
} from '../../metrics/model/histogram'
import {
  type MetricRailHistogram,
  type MetricRailState,
  metricRailProgressFromValue,
  metricRailStopForKey,
  metricValueFromRailProgress,
} from '../model/metricRail'

const QUANTILES = [0.1, 0.24, 0.5, 0.74, 0.9]
const DOMAIN_STEPS = 1000

export interface MetricRailSettings {
  metricKey: string
  metricLabel?: string
  sortDir: 'asc' | 'desc'
  state: MetricRailState
  histogram: MetricRailHistogram | null
  populationComplete: boolean
  onJumpToMetricValue: (value: number) => void
  onRetry?: () => void
}

interface Viewport {
  items: BrowseItemPayload[]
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
  sortDir,
  currentIndex,
  state,
  histogram,
  populationComplete,
  onJumpToMetricValue,
  onRetry,
}: MetricRailSettings & Viewport) {
  const quantiles = useMemo(
    () => histogram ? computeHistogramQuantiles(histogram, QUANTILES) : [],
    [histogram],
  )

  const [hoverProgress, setHoverProgress] = useState<number | null>(null)
  const track = useRef<HTMLDivElement>(null)
  const [drag, setDrag] = useState<number | 'mouse' | null>(null)
  const finishDrag = useCallback(() => {
    if (typeof drag === 'number' && track.current?.hasPointerCapture(drag)) track.current.releasePointerCapture(drag)
    setDrag(null)
    setHoverProgress(null)
  }, [drag])
  useEscapeCancel(drag != null, finishDrag)
  const [previewIndex, setPreviewIndex] = useState<number | null>(null)
  // Step through distinct scores when all are known. In a paged view
  // preview a point on the full distribution, never a partial rank.
  const stops = useMemo(() => {
    if (!populationComplete) return null
    const values: number[] = []
    const index = new Map<number, number>()
    for (const item of items) {
      const score = finiteMetricValue(item.metrics?.[metricKey])
      if (score == null || index.has(score)) continue
      index.set(score, values.length)
      values.push(score)
    }
    return { values, index }
  }, [items, metricKey, populationComplete])

  usePrepaintEffect(() => {
    setHoverProgress(null)
    setPreviewIndex(null)
  }, [metricKey, sortDir, items.length, state])

  const label = metricLabel ?? metricKey
  if (state === 'empty' && !items.length) {
    return <div className="metric-rail-placeholder" aria-hidden="true" />
  }
  if (state !== 'ready' || !histogram) {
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
  // The virtual grid already tracks the leading row. A second listener
  // tied to scrollTop would re-render on every pixel and lose its position
  // whenever a page is prepended. Unscored rows follow every finite score.
  const domain = { min: histogram.min, max: histogram.max }
  const leadingValue = finiteMetricValue(items[currentIndex ?? 0]?.metrics?.[metricKey])
  const scrollValue = leadingValue ?? (sortDir === 'desc' ? domain.min : domain.max)
  const scrollPosition = metricRailProgressFromValue(scrollValue, domain, sortDir)
  const currentStop = stops ? (stops.index.get(scrollValue) ?? 0)
    : domain.min === domain.max ? 0 : Math.round(scrollPosition * DOMAIN_STEPS)
  const stopCount = stops?.values.length ?? (domain.min === domain.max ? 1 : DOMAIN_STEPS + 1)
  const stopValue = (index: number) => stops
    ? stops.values[index] : metricValueFromRailProgress(index / DOMAIN_STEPS, domain, sortDir)
  const preview = previewIndex == null ? null : stopValue(previewIndex)
  const hoverValue = preview ?? (hoverProgress == null ? null : metricValueFromRailProgress(hoverProgress, domain, sortDir))
  const hoverY = preview != null
    ? progressToY(metricRailProgressFromValue(preview, domain, sortDir))
    : hoverProgress != null ? progressToY(hoverProgress) : null
  const isDesc = sortDir === 'desc'
  const jumpEnabled = stopCount > 0
  const railClassName = `w-full h-full rounded bg-surface-inset border border-border/60 ${
    jumpEnabled ? 'peer-focus-visible:outline-2 peer-focus-visible:outline-accent-hover' : ''
  }`
  const scrollY = progressToY(scrollPosition)

  function readPointer(event: React.MouseEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.height <= 0) return
    const y = event.clientY - rect.top
    // Allow taps on the first and last few pixels to select the exact ends.
    const edge = 'pointerType' in event && event.pointerType === 'touch' ? 5 : 2
    const progress = y <= edge ? 0 : y >= rect.height - edge ? 1 : y / rect.height
    setHoverProgress(progress)
    return metricValueFromRailProgress(progress, domain, sortDir)
  }

  // On hybrid devices a mouse can deliver only mouse events. Preventing
  // pointerdown suppresses the matching mousedown on pointer devices.
  function beginDrag(event: React.MouseEvent<HTMLDivElement>, id: number | 'mouse') {
    if (!jumpEnabled || drag != null || event.button !== 0) return
    event.preventDefault()
    setPreviewIndex(null)
    if (typeof id === 'number') event.currentTarget.setPointerCapture(id)
    setDrag(id)
    readPointer(event)
  }

  function commitDrag(event: React.MouseEvent<HTMLDivElement>, id: number | 'mouse') {
    if (drag !== id) return
    const value = readPointer(event)
    finishDrag()
    if (value != null && jumpEnabled) onJumpToMetricValue(value)
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const next = metricRailStopForKey(event.key, previewIndex ?? currentStop, stopCount)
    if (next != null) {
      event.preventDefault()
      setPreviewIndex(next)
    } else if (event.key === 'Escape' && previewIndex != null) {
      event.preventDefault()
      setPreviewIndex(null)
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      if (!event.repeat) onJumpToMetricValue(preview ?? stopValue(currentStop))
    }
  }

  return (
    <div
      ref={track}
      className={`metric-rail-track relative h-full w-full flex items-stretch${jumpEnabled ? ' cursor-crosshair touch-none' : ''}`}
      data-metric-rail={metricKey}
      data-metric-rail-state="ready"
      data-metric-rail-count={histogram.count}
      data-metric-rail-min={histogram.min}
      data-metric-rail-max={histogram.max}
      data-metric-rail-bins={histogram.bins.join(',')}
      data-metric-rail-quantiles={quantiles.join(',')}
      onPointerDown={event => { if (event.isPrimary) beginDrag(event, event.pointerId) }}
      onPointerMove={event => { if (event.isPrimary) readPointer(event) }}
      onPointerUp={event => commitDrag(event, event.pointerId)}
      onPointerCancel={event => { if (event.pointerId === drag) finishDrag() }}
      onLostPointerCapture={event => { if (event.pointerId === drag) finishDrag() }}
      onPointerLeave={() => setHoverProgress(null)}
      onMouseDown={event => beginDrag(event, 'mouse')}
      onMouseMove={event => { if (drag === 'mouse') readPointer(event) }}
      onMouseUp={event => commitDrag(event, 'mouse')}
      onMouseLeave={() => { if (drag === 'mouse') finishDrag() }}
    >
      {jumpEnabled && (
        <input
          type="range"
          className="peer pointer-events-none absolute inset-0 m-0 h-full w-full opacity-0 [writing-mode:vertical-lr]"
          dir="ltr"
          min={0}
          max={stopCount - 1}
          value={previewIndex ?? currentStop}
          aria-orientation="vertical"
          aria-label={`Jump by ${label}`}
          aria-valuetext={String(preview ?? stopValue(currentStop))}
          aria-description="Use the arrow keys to preview a value. Press Enter to jump to the nearest score."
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
      >
        {renderScrollbarBars(histogram, 'var(--border-strong)', { flip: isDesc })}
        {renderQuantileTicks(quantiles, domain, { sortDir, color: 'var(--muted)' })}
      </svg>
      <span className="metric-rail-position" style={{ top: markerTop(scrollY) }} />
      {hoverY != null && <span className="metric-rail-cursor" style={{ top: markerTop(hoverY) }} />}
      {hoverValue != null && hoverY != null && (
        <div
          className="metric-rail-hint"
          style={{ top: markerTop(hoverY) }}
        >
          <span aria-hidden="true">
            {preview == null ? 'Jump near ' : ''}
            {formatMetricValue(hoverValue, preview != null && stops ? undefined : formatHistogramValue(hoverValue, domain))}
            {preview != null && <kbd>Enter</kbd>}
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

// Keep the endpoints fully visible inside the rounded track.
function markerTop(y: number): string {
  return `clamp(3px, ${y}%, 100% - 3px)`
}

function progressToY(progress: number): number {
  return clamp01(progress) * 100
}
