import { useCallback, useLayoutEffect, useMemo, useRef } from 'react'
import { ArrowLeft, ArrowUpToLine, CircleAlert, EqualApproximately, Search, SlidersHorizontal, X } from 'lucide-react'
import { KEYBOARD_FOCUS } from '../../features/browse/model/gridFocus'
import { formatMetricValue } from '../../lib/metricDisplay'
import { CompactLabel, compactLabelParts } from '../../shared/ui/CompactLabel'
import { FilenameText } from '../../shared/ui/FilenameText'
import { NumberText } from '../../shared/ui/NumberText'
import { focusToolbarControl } from '../../shared/ui/toolbar/useToolbarFocus'
import { useDelayedVisibility } from '../../shared/hooks/useDelayedVisibility'
import { GRID_PRESENTATION_GRACE_MS } from '../hooks/useGridPresentation'
import { nearest, observeGalleryRail, RailStep, revealFocusedButton } from './GalleryRail'
import StatusBar, { ActionNotice, statusBarContentKey, useRailItemFocus, type StatusBarProps } from './StatusBar'
import type { ActionFeedback } from '../model/actionFeedback'
import type { FilterChip, FilterSummary } from '../model/filterChips'

function rangeSeparator(upper: string) {
  return upper.startsWith('-') ? ' to ' : '–'
}

function rangeOperator({ operator, approximate }: Extract<FilterSummary, { bounds: string[] }>, symbol = false) {
  if (!operator) return
  // Avoid stacking two math symbols before an approximate threshold.
  if (approximate) return operator === '>=' ? 'Min' : 'Max'
  return symbol ? (operator === '>=' ? '≥' : '≤') : operator
}

function filterAction({ summary, label }: FilterChip) {
  const title = `Clear filter ${label}`
  if (!summary || 'term' in summary) return { title, 'aria-label': title }
  // Category names come from the visible options. Their number changes
  // with the width of the rail. Retain full paths and precision separately.
  if ('options' in summary) return { title, 'aria-description': label }
  const [lower, upper] = summary.bounds
  const value = upper ? lower + rangeSeparator(upper) + upper : lower
  const display = [summary.field, summary.unavailable && '(unavailable)', rangeOperator(summary), value]
    .filter(Boolean).join(' ')
  return {
    title,
    'aria-label': `Clear filter ${display}`,
    'aria-description': display === label ? undefined : label,
  }
}

function FilterOptions({ options, more }: Extract<FilterSummary, { options: string[] }>) {
  const parts = useMemo(() => compactLabelParts(options), [options])
  return (
    <span className="filter-options">
      {options.map((option, index) => (
        <span className="truncate" dir={/\.[a-z0-9]{1,12}$/i.test(option) ? 'rtl' : undefined} key={index}>
          <bdi><CompactLabel text={option} parts={parts.get(option)} /></bdi>
        </span>
      ))}
      {more > 0 && (
        <>
          <span>+{more}</span>
          <span className="filter-remaining">+{options.length + more - 1}</span>
        </>
      )}
    </span>
  )
}

function FilterChipSummary({ summary, fields }: { summary: FilterSummary; fields: ReturnType<typeof compactLabelParts> }) {
  if ('term' in summary) {
    return (
      <span className="filter-summary filter-text" aria-hidden>
        <span className="filter-field">{summary.field}</span>{' '}
        <span className="filter-term">“<bdi className="truncate">{summary.term}</bdi>”</span>
      </span>
    )
  }
  const unavailable = 'unavailable' in summary && summary.unavailable
  return (
    <span className="filter-summary" aria-hidden={'bounds' in summary || undefined}>
      {'options' in summary && <span className="sr-only">Clear filter </span>}
      <span className="filter-field">
        <span className={unavailable ? 'min-w-[10ch]' : undefined}>
          <CompactLabel text={summary.field} parts={fields.get(summary.field)} />
        </span>
        {unavailable && ' (unavailable)'}
      </span>{' '}
      {'bounds' in summary ? (
        <span className="filter-bounds">
          {summary.operator && `${rangeOperator(summary, true)} `}
          {summary.approximate && <EqualApproximately size={14} aria-hidden />}
          <NumberText label={summary.bounds[0]} />
          {summary.bounds[1] && (
            <>
              {rangeSeparator(summary.bounds[1])}
              <NumberText label={summary.bounds[1]} />
            </>
          )}
        </span>
      ) : <FilterOptions {...summary} />}
    </span>
  )
}

function restoreSearchFocus(chip: HTMLButtonElement) {
  if (chip !== document.activeElement) return
  const rail = chip.closest('[data-grid-top-rail]')
  // WebKit can deliver the toolbar's media query after this resize.
  requestAnimationFrame(() => {
    if (rail?.isConnected && document.activeElement === document.body) focusToolbarControl('clear-search')
  })
}

function FilterButton({ chip, fields, prepareRemoval }: {
  chip: FilterChip
  fields: ReturnType<typeof compactLabelParts>
  prepareRemoval: (button: HTMLButtonElement) => void
}) {
  const ref = useRailItemFocus(prepareRemoval)
  return (
    <button
      ref={ref} type="button" className="filter-chip" {...filterAction(chip)}
      onClick={event => {
        prepareRemoval(event.currentTarget)
        chip.onRemove()
      }}
    >
      {chip.summary
        ? <FilterChipSummary summary={chip.summary} fields={fields} />
        : <span className="truncate">{chip.label}</span>}
      <X size={15} aria-hidden />
    </button>
  )
}

type GridTopSimilarity = {
  embedding: string
  minScore: number | null
  topK: number
  queryPath: string | null
}

export type EarlierImages = {
  offset: number
  loaded: number
  pending: boolean
  loadingPrevious: boolean
  failed: boolean
  loadPrevious?: () => void
  goToStart: () => void
}

function GalleryRange({ offset, loaded, pending, loadingPrevious, failed, loadPrevious, goToStart }: EarlierImages) {
  const ref = useRailItemFocus()
  const delayed = useDelayedVisibility(loadingPrevious, GRID_PRESENTATION_GRACE_MS)
  const busy = loadingPrevious && delayed
  const start = (offset + 1).toLocaleString()
  const end = (offset + loaded).toLocaleString()
  const retry = failed && !pending
  return (
    <div ref={ref} className="grid-top-context-item gallery-range" data-gallery-range
      role="group" aria-label="Earlier images" aria-busy={pending || undefined}>
      <span role="status" aria-atomic="true">
        <span className="range-prefix">Loaded </span>{loaded === 1 ? start : `${start}–${end}`}
        {retry && <span className="sr-only">. Couldn’t load previous images.</span>}
      </span>
      <button type="button" className="gallery-tool range-previous"
        data-error={retry || undefined} data-loading={busy || undefined}
        aria-disabled={pending || !loadPrevious || undefined} onClick={pending ? undefined : loadPrevious}
        aria-label={retry ? 'Retry loading previous images' : busy ? 'Loading previous images' : undefined}>
        {retry ? <><CircleAlert size={15} aria-hidden />Retry</> : busy ? 'Loading…' : 'Load previous'}
      </button>
      <button type="button" className="gallery-tool range-start" aria-label="Go to start" title="Go to start"
        aria-disabled={pending || undefined} onClick={pending ? undefined : goToStart}>
        <ArrowUpToLine className="range-start-icon" size={16} aria-hidden />
        <span className="range-start-label">Go to start</span>
      </button>
    </div>
  )
}

type GridTopStackProps = {
  statusBarProps: StatusBarProps
  resultCount?: number | null
  scopeTotal?: number | null
  onGoToPosition?: () => void
  earlierImages?: EarlierImages | null
  onReturnToGrid: () => void
  actionFeedback: ActionFeedback | null
  onDismissActionFeedback?: () => void
  similarity: GridTopSimilarity | null
  similarityPending?: boolean
  onAdjustSearch?: () => void
  onExitSimilarity: () => void
  collapsedSearch?: { value: string; onClear: () => void }
  filterChips: FilterChip[]
  onClearFilters: () => void
}

// The toolbar gives its count slot to selection. Keep the same jump action
// beside the filters, outside the scrolling list.
function GalleryResultCount({ resultCount, scopeTotal, onGoToPosition }: Pick<
  GridTopStackProps, 'resultCount' | 'scopeTotal' | 'onGoToPosition'
>) {
  const ref = useRailItemFocus<HTMLButtonElement>()
  if (resultCount == null) return null
  const amount = resultCount.toLocaleString()
  const scope = scopeTotal != null && scopeTotal !== resultCount
    ? `of ${scopeTotal.toLocaleString()}` : resultCount === 1 ? 'item' : 'items'
  const label = `${amount} ${scope}`
  return (
    <button type="button" ref={ref} className="gallery-result-count" data-gallery-result-count
      aria-label={`${label}, Go to position`} aria-haspopup="dialog" aria-keyshortcuts="G"
      title={`${label}\nGo to position (G)`}
      tabIndex={onGoToPosition ? undefined : -1} aria-disabled={!onGoToPosition || undefined}
      onClick={onGoToPosition}>
      <span>{amount}</span>{' '}<span>{scope}</span>
    </button>
  )
}

export default function GridTopStack({
  statusBarProps,
  resultCount,
  scopeTotal,
  onGoToPosition,
  earlierImages,
  onReturnToGrid,
  actionFeedback,
  onDismissActionFeedback,
  similarity,
  similarityPending = false,
  onAdjustSearch,
  onExitSimilarity,
  collapsedSearch,
  filterChips,
  onClearFilters,
}: GridTopStackProps): JSX.Element {
  const railRef = useRef<HTMLDivElement>(null)
  // A repeated field can reuse a button for its next condition. Restore
  // keyboard focus by position after React commits the remaining controls.
  const removedIndex = useRef<number | null>(null)
  const prepareRemoval = useCallback((button: HTMLButtonElement) => {
    const rail = railRef.current
    if (!rail || button !== document.activeElement) return
    removedIndex.current = button.matches(':focus-visible')
      ? Array.from(rail.querySelectorAll('.filter-chip')).indexOf(button) : null
    rail.focus({ preventScroll: true })
  }, [])
  useLayoutEffect(() => {
    const index = removedIndex.current
    removedIndex.current = null
    const rail = railRef.current
    if (index === null || !rail || document.activeElement !== rail) return
    const remaining = rail.querySelectorAll<HTMLButtonElement>('.filter-chip')
    remaining[Math.min(index, remaining.length - 1)]?.focus(KEYBOARD_FOCUS)
  }, [collapsedSearch?.value, filterChips])
  const bindSearchChip = useRailItemFocus(restoreSearchFocus)
  const reset = useRailItemFocus<HTMLButtonElement>()
  const fields = useMemo(() => compactLabelParts(filterChips.flatMap(({ summary }) =>
    summary && !('term' in summary) ? [summary.field] : [],
  )), [filterChips])
  const previousContextRef = useRef({
    status: '',
    range: false,
    action: null as string | null,
    similarity: null as string | null,
  })
  const statusKey = statusBarContentKey(statusBarProps)
  const actionKey = actionFeedback
    ? `${actionFeedback.kind}\u0000${actionFeedback.message}`
    : null
  const similarityKey = similarity
    ? `${similarity.embedding}\u0000${similarity.queryPath ?? ''}`
    : null
  const seed = similarity?.queryPath?.replace(/^\//, '')
  const range = earlierImages && earlierImages.offset > 0 && earlierImages.loaded > 0 ? earlierImages : null
  const hasRange = Boolean(range)
  const otherContext = Boolean(
    statusKey || actionFeedback || similarity || similarityPending || collapsedSearch || filterChips.length
  )
  const hasContext = hasRange || otherContext

  useLayoutEffect(() => {
    const previous = previousContextRef.current
    const statusIntroduced = statusKey !== '' && statusKey !== previous.status
    const rangeChanged = hasRange !== previous.range
    const actionIntroduced = actionKey !== null && actionKey !== previous.action
    const similarityIntroduced = (
      similarityKey !== null && similarityKey !== previous.similarity
    )
    previousContextRef.current = {
      status: statusKey,
      range: hasRange,
      action: actionKey,
      similarity: similarityKey,
    }
    const rail = railRef.current
    if (!rail) return
    if (!hasContext && document.activeElement === rail) {
      if (previous.range) {
        // A final prepend can replace the old tab stop while the grid restores its scroll position.
        queueMicrotask(() => {
          if (rail.isConnected && rail.tabIndex === -1 && document.activeElement === rail) onReturnToGrid()
        })
      } else onReturnToGrid()
      return
    }
    const introducedContext = similarityIntroduced
      ? rail.querySelector<HTMLElement>('[data-grid-top-similarity]')
      : actionIntroduced
        ? rail.querySelector<HTMLElement>('[data-grid-top-action]')
        : null
    if (introducedContext) {
      introducedContext.scrollIntoView(nearest)
      if (similarityIntroduced) introducedContext.querySelector('button')?.focus({ preventScroll: true })
    } else if (statusIntroduced || (rangeChanged && !rail.contains(document.activeElement))) {
      rail.scrollLeft = 0
    } else revealFocusedButton(rail)
    // A new notice can push the focused paging or clear action out of sight.
    const active = document.activeElement
    if ((introducedContext || statusIntroduced) && active && active !== rail && rail.contains(active)) {
      const button = active.getBoundingClientRect()
      const view = rail.getBoundingClientRect()
      if (button.left < view.left - 1 || button.right > view.right + 1) rail.focus({ preventScroll: true })
    }
  }, [actionKey, collapsedSearch?.value, filterChips.length, hasContext, hasRange, onReturnToGrid, similarityKey, statusKey])

  useLayoutEffect(() => {
    const rail = railRef.current
    if (rail && hasContext) return observeGalleryRail(rail)
  }, [actionKey, collapsedSearch?.value, filterChips, hasContext, hasRange, similarityKey, statusKey])

  const clear = (action: () => void) => {
    const rail = railRef.current
    if (rail?.parentElement?.contains(document.activeElement)) rail.focus({ preventScroll: true })
    action()
  }
  return (
    <div
      hidden={!hasContext}
      data-grid-top-stack
      data-range-only={hasRange && !otherContext || undefined}
      data-filter-count={filterChips.length}
      className="grid-top-stack"
    >
      {hasContext && resultCount != null && (
        <GalleryResultCount resultCount={resultCount} scopeTotal={scopeTotal} onGoToPosition={onGoToPosition} />
      )}
      {hasContext && <RailStep rail={railRef} previous />}
      {hasContext && <RailStep rail={railRef} />}
      <div
        ref={railRef}
        data-grid-top-rail
        className="grid-top-rail scrollbar-thin"
        role="region"
        aria-label="Gallery filters and status"
        tabIndex={hasContext ? 0 : -1}
        onFocus={({ currentTarget }) => revealFocusedButton(currentTarget)}
        onKeyDown={(event) => {
          // Holding Enter through a removal must not clear the next filter.
          if (event.repeat && event.key === 'Enter') event.preventDefault()
          // WebKit can resume Tab after a suppressed second tap, skipping the
          // whole strip and landing on Clear all despite focus on the rail.
          if (event.key === 'Tab' && event.target === event.currentTarget && event.currentTarget.scrollLeft > 0
            && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
            const first = event.currentTarget.querySelector<HTMLButtonElement>('button:enabled')
            first?.focus(KEYBOARD_FOCUS)
            if (first === document.activeElement) event.preventDefault()
          }
        }}
      >
        <StatusBar {...statusBarProps} />
        {actionFeedback && <ActionNotice feedback={actionFeedback} onDismiss={onDismissActionFeedback} />}
        {range && <GalleryRange {...range} />}
        {similarityPending && !similarity && (
          <button type="button" className="gallery-tool" onClick={() => clear(onExitSimilarity)}>
            <X size={16} aria-hidden />Cancel similarity search
          </button>
        )}
        {similarity && (
          <div data-grid-top-similarity className="grid-top-context-item gallery-similarity">
            <button
              type="button"
              className="gallery-tool"
              aria-label="Exit similarity"
              disabled={similarityPending}
              title="Back to gallery"
              onClick={() => clear(onExitSimilarity)}
            >
              <ArrowLeft size={17} aria-hidden /><span>Exit similarity</span>
            </button>
            <h1>
              {seed ? (
                <button
                  type="button"
                  className="gallery-tool gallery-seed"
                  aria-label={`Similar to ${seed}, adjust search`}
                  aria-haspopup="dialog"
                  title={`Adjust search\n${similarity.queryPath}`}
                  disabled={!onAdjustSearch || similarityPending}
                  onClick={onAdjustSearch}
                >
                  <span className="gallery-seed-prefix">Similar to</span>
                  <span className="gallery-seed-name"><FilenameText name={seed} thumbnail /></span>
                  <SlidersHorizontal size={15} aria-hidden />
                </button>
              ) : 'Private vector search'}
            </h1>
            <span className="gallery-similarity-scope">All folders</span>
            <span className="gallery-similarity-detail">{similarity.embedding}</span>
            <span className="gallery-similarity-detail">Limit {similarity.topK}</span>
            {similarity.minScore != null && (
              <span className="gallery-similarity-detail" title={String(similarity.minScore)}>
                Minimum score <span aria-hidden>{formatMetricValue(similarity.minScore)}</span>
                <span className="sr-only">{similarity.minScore}</span>
              </span>
            )}
          </div>
        )}
        {collapsedSearch && (
          <button
            ref={bindSearchChip}
            type="button"
            className="filter-chip"
            aria-label={`Clear search for “${collapsedSearch.value}”`}
            title={`Clear search for “${collapsedSearch.value}”`}
            onClick={(event) => {
              prepareRemoval(event.currentTarget)
              collapsedSearch.onClear()
            }}
          >
            <Search size={15} aria-hidden />
            <span className="truncate">{collapsedSearch.value}</span>
            <X size={15} aria-hidden />
          </button>
        )}
        {filterChips.map(chip => (
          <FilterButton key={chip.id} chip={chip} fields={fields} prepareRemoval={prepareRemoval} />
        ))}
      </div>
      {filterChips.length > 1 && (
        <button ref={reset} type="button" className="gallery-tool" onClick={() => clear(onClearFilters)}>
          {collapsedSearch ? 'Clear filters' : 'Clear all'}
        </button>
      )}
    </div>
  )
}
