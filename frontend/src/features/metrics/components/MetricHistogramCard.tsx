import { FacetSummary } from './FacetSummary'
import HistogramScale from './HistogramScale'
import { NumberText } from '../../../shared/ui/NumberText'
import { Check } from 'lucide-react'
import { memo, useId, useMemo, useRef, type ReactNode } from 'react'
import type { FilterAST, MetricBounds, MetricFilter } from '../../../lib/types'
import { formatMetricBound, formatMetricValue } from '../../../lib/metricDisplay'
import { getMetricMissingFilter, getMetricRangeFilter } from '../../browse/model/filters'
import { useMetricHistogramInteraction } from '../hooks/useMetricHistogramInteraction'
import { useFilterDraft, type FilterDraft } from '../hooks/useFilterDraft'
import {
  clamp,
  computeHistogramFromValues,
  describeHistogramDomain,
  formatHistogramValue,
  formatInputValue,
  histogramBarHeights,
  histogramBarIndex,
  histogramPosition,
  resolveRangeDraft,
  type Histogram,
  type Range,
  type RangeDraft,
} from '../model/histogram'
import { usePrepaintEffect, type FacetFieldState, type FacetSelectionSize } from '../model/facetPresentation'
import type { FacetScope } from '../model/metricValues'

type RangeEdit = (RangeDraft & { showError?: boolean }) | null
type RangeEdits = Map<string, FilterDraft<RangeEdit>>

function rangeIdentity(key: string, filter: MetricFilter) {
  return JSON.stringify(filter === 'missing' ? [key, filter] : [key, filter?.min, filter?.max])
}

export function useRangeEdits(filters: FilterAST, resetKey: string, revision: number) {
  const edits = useMemo<RangeEdits>(() => new Map(), [resetKey, revision])
  // Clear rejected edits even for fields outside the virtual viewport.
  // Otherwise Clear all followed by Back can revive the rejected bound.
  usePrepaintEffect(() => {
    for (const [key, draft] of edits) {
      if (draft.filterIdentity === null) continue
      const filter = getMetricMissingFilter(filters, key) ? 'missing' : getMetricRangeFilter(filters, key)
      if (draft.filterIdentity !== rangeIdentity(key, filter)) edits.delete(key)
    }
  }, [edits, filters])
  return edits
}

export interface MetricHistogramCardProps {
  metricKey: string
  metricLabel?: string
  populationValues: number[]
  filteredValues: number[]
  populationHistogram?: ReturnType<typeof computeHistogramFromValues>
  filteredHistogram?: ReturnType<typeof computeHistogramFromValues>
  selectedValues?: number[]
  selectionSize?: FacetSelectionSize
  filters: FilterAST
  edits?: RangeEdits
  onChangeRange: (key: string, range: MetricFilter) => void
  title?: ReactNode
  scope?: FacetScope
  state?: FacetFieldState
  embedded?: boolean
}

const BIN_COUNT = 40

export default function MetricHistogramCard({
  metricKey,
  metricLabel,
  populationValues,
  filteredValues,
  populationHistogram,
  filteredHistogram,
  selectedValues = [],
  selectionSize = selectedValues.length,
  filters,
  edits,
  onChangeRange,
  title,
  scope,
  state = 'ready',
  embedded = false,
}: MetricHistogramCardProps) {
  const population = useMemo(() => (
    populationHistogram ?? computeHistogramFromValues(populationValues, BIN_COUNT)
  ), [populationHistogram, populationValues])
  const filteredReady = typeof scope?.filtered !== 'string'
  const filtered = useMemo(() => {
    if (!filteredReady || !population) return null
    return filteredHistogram ?? computeHistogramFromValues(filteredValues, population.bins.length, population)
  }, [filteredHistogram, filteredValues, population, filteredReady])

  const activeRange = getMetricRangeFilter(filters, metricKey)
  const onlyMissing = getMetricMissingFilter(filters, metricKey)
  const domain = population ? { min: population.min, max: population.max, bins: population.bins.length } : null
  const [draft, setDraft] = useFilterDraft<RangeEdit>(
    rangeIdentity(metricKey, onlyMissing ? 'missing' : activeRange), null, edits, metricKey,
  )
  const messageId = useId()
  const minimumRef = useRef<HTMLInputElement>(null)
  const maximumRef = useRef<HTMLInputElement>(null)
  const missingRef = useRef<HTMLButtonElement>(null)
  const statusRef = useRef<HTMLDivElement>(null)
  const replacingDraft = useRef(false)
  const result = draft && domain ? resolveRangeDraft(draft, activeRange) : null
  const inverted = activeRange?.min !== undefined && activeRange.max !== undefined && activeRange.min > activeRange.max
  const error = !draft && inverted ? 'order' : draft?.showError ? result?.error : undefined
  usePrepaintEffect(() => {
    if (draft) return
    // An incomplete exponent reads as an empty string. React cannot tell
    // that the browser still has visible characters to clear in that case.
    for (const input of [minimumRef.current, maximumRef.current]) {
      if (input?.validity.badInput) input.value = ''
    }
  }, [draft])
  const applyRange = (range: MetricFilter) => {
    setDraft(null)
    onChangeRange(metricKey, range)
  }
  const commit = (bound: keyof Range) => {
    if (!draft?.[bound] || !result) return
    if (result.error) setDraft({ ...draft, showError: true })
    else applyRange(result.range)
  }
  const {
    svgRef,
    hoverValue,
    dragRange,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onPointerLeave,
  } = useMetricHistogramInteraction({
    metricKey,
    domain,
    activeRange,
    onChangeRange: applyRange,
  })
  const displayRange = dragRange ?? activeRange
  const highlight = dragRange ?? (onlyMissing || inverted ? null : activeRange)
  const selectedValue = selectionSize === 1 ? selectedValues[0] : null
  const displayLabel = metricLabel ?? metricKey
  const selectedHistogram = useMemo(() => {
    if (!population || typeof selectionSize !== 'number' || selectionSize < 2) return null
    // The viewer can keep a selection from outside the current search.
    // Do not turn those values into extra bars at the domain boundaries.
    const visible = selectedValues.filter(value => value >= population.min && value <= population.max)
    return computeHistogramFromValues(visible, population.bins.length, population)
  }, [selectedValues, selectionSize, population])
  const displayState = population && domain ? 'ready' : state === 'ready' ? 'empty' : state
  // A range excludes missing values by definition. Keep the alternative
  // available even when no current match has a gap.
  const hasMissing = (displayState === 'ready' || displayState === 'empty')
    && ((scope?.population ?? 0) > (population?.count ?? 0)
      || (typeof scope?.filtered === 'number' && scope.filtered > (filtered?.count ?? 0)))
  const showMissing = onlyMissing || hasMissing
  const fallbackControl = domain ? minimumRef : statusRef
  const missingLabel = `Only missing values for ${displayLabel}`

  const populationMaxBin = population ? Math.max(1, ...population.bins) : 1
  const cursor = domain && hoverValue != null
    ? formatMetricValue(hoverValue, formatHistogramValue(hoverValue, domain)) : null
  return (
    <div
      className={embedded ? 'flex h-full flex-col' : 'ui-card flex h-96 flex-col'}
      data-metric-histogram-card={metricKey}
      data-facet-state={displayState}
    >
      {title}
      <FacetSummary
        fieldName={displayLabel}
        controlRef={onlyMissing && hasMissing ? missingRef : fallbackControl}
        state={displayState}
        population={population?.count ?? 0}
        scope={scope}
        filtered={filtered?.count ?? 0}
        selected={selectedValues.length}
        selectionSize={selectionSize}
        selectionValue={selectedValue}
        active={!!activeRange || onlyMissing || !!error}
        onClear={() => applyRange(null)}
      />
      {displayState === 'ready' && population && domain ? (
        <svg
          ref={svgRef}
          viewBox={`0 0 ${domain.bins} 100`}
          preserveAspectRatio="none"
          role="img"
          aria-label={`${displayLabel} distribution ${describeHistogramDomain(domain)}`}
          className="facet-histogram"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onLostPointerCapture={onPointerCancel}
          onPointerLeave={onPointerLeave}
        >
          <Bars histogram={population} color="var(--histogram-base)" scaleMax={populationMaxBin} />
          {filtered && <Bars histogram={filtered} color="var(--accent-hover)" scaleMax={populationMaxBin} />}
          {selectedHistogram && (
            <g data-histogram-series="selection">
              <Bars histogram={selectedHistogram} color="var(--highlight)" opacity={1} scaleMax={populationMaxBin} />
              <SelectionTicks histogram={selectedHistogram} scaleMax={populationMaxBin} />
            </g>
          )}
          {highlight && renderRange(highlight, domain, !!dragRange)}
          {selectedValue != null && renderValueMarker(selectedValue, domain, {
            color: 'var(--highlight)',
            strokeWidth: 2,
          })}
          {hoverValue != null && !dragRange && renderValueMarker(hoverValue, domain, {
            color: 'rgba(255,255,255,0.75)',
            strokeWidth: 1.25,
            dashed: true,
          })}
        </svg>
      ) : (
        <div ref={statusRef} className="facet-status facet-histogram" tabIndex={-1} role="status">
          {displayState === 'pending'
            ? 'Loading values for this metric…'
            : displayState === 'error'
              ? 'Could not load values for this metric.'
              : 'No values found for this metric.'}
        </div>
      )}
      <div
        className="flex items-center justify-center text-[11px] leading-4 text-muted tabular-nums whitespace-nowrap"
        data-histogram-footer
      >
        {dragRange ? (
          <span className="text-text">
            Release to filter
            <span className="sr-only"> from {dragRange.min} to {dragRange.max}</span>
          </span>
        ) : error ? (
          <span id={messageId} className="text-danger" role="alert">
            {error === 'order' ? 'Min exceeds Max.' : error === 'min' ? 'Check Min.' : 'Check Max.'}
          </span>
        ) : cursor != null ? (
          <span className="text-text" data-histogram-cursor title={`Cursor: ${hoverValue}`}>
            <span className={showMissing || cursor.length > 19 ? 'sr-only' : undefined}>Cursor: </span>
            <span aria-hidden="true">{cursor}</span>
            <span className="sr-only">{hoverValue}</span>
          </span>
        ) : displayRange && domain ? (
          <HistogramScale domain={domain} />
        ) : domain ? (
          <span>Drag to filter</span>
        ) : null}
        {showMissing && (
          <button
            ref={missingRef}
            type="button"
            className="facet-missing"
            data-card-action="missing"
            aria-label={missingLabel}
            aria-pressed={onlyMissing}
            title={missingLabel}
            onMouseDown={(event) => {
              if (!draft || event.button !== 0) return
              // Move focus off the number field without applying a bound
              // the next click replaces. Tabbing out still commits it.
              replacingDraft.current = true
              event.currentTarget.focus({ preventScroll: true })
              replacingDraft.current = false
            }}
            onClick={(event) => {
              // A saved filter can outlive the last missing value. Its
              // toggle disappears on clear, so retain the keyboard position.
              if (!hasMissing && event.detail === 0) fallbackControl.current?.focus({ preventScroll: true })
              applyRange(onlyMissing ? null : 'missing')
            }}
          >
            <Check size={13} aria-hidden />
            <span><span>Only </span>missing</span>
          </button>
        )}
      </div>
      <div className="histogram-fields grid grid-cols-2 gap-2 mt-auto items-end">
        {(['min', 'max'] as const).map((bound) => {
          const invalid = !dragRange && (error === bound || error === 'order')
          const value = activeRange?.[bound]
          const projected = value === undefined ? '' : formatInputValue(value)
          const other = bound === 'min' ? 'max' : 'min'
          // An empty field has no value to edit. Keep its hint short on
          // focus too, or a narrow editor can cut off the exponent.
          const placeholder = activeRange && value === undefined
            ? (bound === 'min' ? 'No minimum' : 'No maximum')
            : domain ? formatMetricBound(domain[bound], domain[other]) : ''
          const exact = projected || (!activeRange && domain ? formatInputValue(domain[bound]) : placeholder)
          // Preview both endpoints over the native fields. Editing and
          // cancelling must preserve even an incomplete number such as "1e".
          const reading = displayRange?.[bound]
          const restingLabel = reading === undefined
            ? placeholder : formatMetricBound(reading, displayRange?.[other])
          const overlay = (restingLabel !== (projected || placeholder) || restingLabel.length > 12) && !draft?.[bound] && !invalid
          const longValue = restingLabel.length > 21 ? 'extra' : restingLabel.length >= 18 || undefined
          return (
            <label key={bound} className="relative">
              <span className="ui-label">{bound === 'min' ? 'Min' : 'Max'}</span>
              <input
                ref={bound === 'min' ? minimumRef : maximumRef}
                type="number"
                aria-label={`${displayLabel} ${bound === 'min' ? 'minimum' : 'maximum'}`}
                aria-description={!activeRange && !draft?.[bound] && exact !== placeholder ? exact : undefined}
                aria-describedby={invalid ? messageId : undefined}
                aria-invalid={invalid || undefined}
                step="any"
                className="ui-input ui-number w-full"
                data-long-value={longValue}
                value={draft?.[bound]?.value ?? projected}
                placeholder={placeholder}
                title={draft?.[bound]?.value ?? exact}
                disabled={!domain}
                onBlur={() => {
                  if (!replacingDraft.current) commit(bound)
                }}
                onInput={(event) => {
                  const { value, validity } = event.currentTarget
                  setDraft({ ...draft, [bound]: { value, badInput: validity.badInput } }, true)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    commit(bound)
                  } else if (event.key === 'Escape' && draft) {
                    event.preventDefault()
                    setDraft(null)
                  }
                }}
              />
              {(dragRange || overlay) && (
                <span
                  className="ui-input histogram-field-value pointer-events-none hidden items-center"
                  data-long-value={longValue}
                  data-range-preview={dragRange ? bound : undefined}
                  aria-hidden="true"
                >
                  <NumberText label={restingLabel} value={reading} />
                </span>
              )}
            </label>
          )
        })}
      </div>
    </div>
  )
}

// Pointer movement updates only the range and cursor, never the distributions.
const Bars = memo(function Bars({ histogram, color, opacity = 0.9, scaleMax }: {
  histogram: Histogram
  color: string
  opacity?: number
  scaleMax: number
}) {
  const heights = histogramBarHeights(histogram.bins, scaleMax)
  return heights.map((height, i) => {
    return (
      <rect
        key={`${color}-${i}`}
        x={histogramBarIndex(histogram, i) + 0.05}
        y={100 - height}
        width={0.9}
        height={height}
        fill={color}
        opacity={opacity}
      />
    )
  })
})

// A few picks among thousands can be shorter than one screen pixel. Mark
// their bins with a narrow tick, independent of the shared bar height scale.
const SelectionTicks = memo(function SelectionTicks({ histogram, scaleMax }: {
  histogram: Histogram
  scaleMax: number
}) {
  const ticks = histogram.bins.map((count, index) => (
    count && count < scaleMax * 0.08 ? `M${histogramBarIndex(histogram, index) + 0.5} 100v-14` : ''
  )).join('')
  if (!ticks) return null
  return (
    <g data-selection-ticks="" aria-hidden="true">
      <path d={ticks} vectorEffect="non-scaling-stroke" stroke="var(--surface-inset)" strokeWidth={4} strokeLinecap="square" />
      <path d={ticks} vectorEffect="non-scaling-stroke" stroke="var(--highlight)" strokeWidth={2} />
    </g>
  )
})

function renderRange(range: MetricBounds, domain: Range & { bins: number }, dragging: boolean) {
  // Only the painted highlight ends at this folder's extrema.
  const min = range.min ?? domain.min
  const max = range.max ?? domain.max
  if (max < domain.min || min > domain.max) return null
  const start = histogramPosition(min, domain.min, domain.max)
  const end = histogramPosition(max, domain.min, domain.max)
  const x = domain.bins * Math.min(start, end)
  const w = domain.bins * Math.abs(end - start)
  const left = clamp(w === 0 ? x - 0.25 : x, 0, domain.bins - 0.5)
  const width = Math.max(0.5, w)
  return (
    <>
      {dragging && (
        <g fill="var(--surface-inset)" opacity={0.55}>
          <rect x={0} width={left} height={100} />
          <rect x={left + width} width={Math.max(0, domain.bins - left - width)} height={100} />
        </g>
      )}
      <rect
        x={left}
        y={0}
        width={width}
        height={100}
        fill="rgba(255,255,255,0.08)"
        stroke="rgba(255,255,255,0.75)"
        strokeWidth={1.25}
        vectorEffect="non-scaling-stroke"
      />
    </>
  )
}

function renderValueMarker(
  value: number,
  domain: Range & { bins: number },
  options: { color: string; strokeWidth: number; dashed?: boolean }
) {
  if (value < domain.min || value > domain.max) return null
  const t = histogramPosition(value, domain.min, domain.max)
  // Endpoints belong to the first and last bars. Keep the entire marker
  // inside the plot even at the narrowest panel width.
  const x = clamp(domain.bins * t, 0.5, domain.bins - 0.5)
  const line = { x1: x, y1: 0, x2: x, y2: 100, vectorEffect: 'non-scaling-stroke' }
  return (
    <g strokeDasharray={options.dashed ? '3 3' : undefined} opacity={0.95}>
      <line {...line} stroke="var(--surface-inset)" strokeWidth={options.strokeWidth + 2} />
      <line {...line} stroke={options.color} strokeWidth={options.strokeWidth} />
    </g>
  )
}
