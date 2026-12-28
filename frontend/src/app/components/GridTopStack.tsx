import { useLayoutEffect, useRef } from 'react'
import { ArrowLeft, ArrowUpToLine, CircleAlert, EqualApproximately, Search, SlidersHorizontal, X } from 'lucide-react'
import { FilenameText } from '../../shared/ui/FilenameText'
import { NumberText } from '../../shared/ui/NumberText'
import { useDelayedVisibility } from '../../shared/hooks/useDelayedVisibility'
import { GRID_PRESENTATION_GRACE_MS } from '../hooks/useGridPresentation'
import StatusBar, { ActionNotice, statusBarContentKey, useRailItemFocus, type StatusBarProps } from './StatusBar'
import type { ActionFeedback } from '../model/actionFeedback'
import type { FilterChip, FilterSummary } from '../model/filterChips'

function rangeSeparator(upper: string) {
  return upper.startsWith('-') ? ' to ' : '–'
}

function filterAction({ summary, label }: FilterChip) {
  const title = `Clear filter ${label}`
  if (!summary) return { title, 'aria-label': title }
  // Category names come from the visible options. Their number changes
  // with the width of the rail. Retain full paths and precision separately.
  if ('options' in summary) return { title, 'aria-description': label }
  const [lower, upper] = summary.bounds
  const value = upper ? lower + rangeSeparator(upper) + upper : lower
  const display = [summary.field, summary.unavailable && '(unavailable)', summary.operator, value]
    .filter(Boolean).join(' ')
  return {
    title,
    'aria-label': `Clear filter ${display}`,
    'aria-description': display === label ? undefined : label,
  }
}

function FilterChipSummary({ summary }: { summary: FilterSummary }) {
  const unavailable = 'unavailable' in summary && summary.unavailable
  return (
    <span className="filter-summary" aria-hidden={'bounds' in summary || undefined}>
      {'options' in summary && <span className="sr-only">Clear filter </span>}
      <span className="filter-field">
        <span className={unavailable ? 'min-w-[10ch]' : undefined}>{summary.field}</span>
        {unavailable && ' (unavailable)'}
      </span>{' '}
      {'bounds' in summary ? (
        <span className="filter-bounds">
          {summary.approximate && <EqualApproximately size={14} aria-hidden />}
          {summary.operator && `${summary.operator} `}
          <NumberText label={summary.bounds[0]} />
          {summary.bounds[1] && (
            <>
              {rangeSeparator(summary.bounds[1])}
              <NumberText label={summary.bounds[1]} />
            </>
          )}
        </span>
      ) : (
        <span className="filter-options">
          {summary.options.map((option, index) => (
            <span className="truncate" dir={/\.[a-z0-9]{1,12}$/i.test(option) ? 'rtl' : undefined} key={index}>
              <bdi>{option}</bdi>
            </span>
          ))}
          {summary.more > 0 && (
            <>
              <span>+{summary.more}</span>
              <span className="filter-remaining">+{summary.options.length + summary.more - 1}</span>
            </>
          )}
        </span>
      )}
    </span>
  )
}

export type GridTopSimilarity = {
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
        <ArrowUpToLine size={16} aria-hidden /><span>Go to start</span>
      </button>
    </div>
  )
}

type GridTopStackProps = {
  statusBarProps: StatusBarProps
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

export default function GridTopStack({
  statusBarProps,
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
      introducedContext.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      if (similarityIntroduced) introducedContext.querySelector('button')?.focus({ preventScroll: true })
    } else if (statusIntroduced) {
      rail.scrollLeft = 0
    }
  }, [actionKey, hasContext, hasRange, onReturnToGrid, similarityKey, statusKey])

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
      <div
        ref={railRef}
        data-grid-top-rail
        className="grid-top-rail scrollbar-thin"
        role="region"
        aria-label="Gallery filters and status"
        tabIndex={hasContext ? 0 : -1}
        onFocus={({ target }) => {
          if (target.matches('.filter-chip:focus-visible')) {
            target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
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
                  <span className="gallery-seed-name"><FilenameText name={seed} /></span>
                  <SlidersHorizontal size={15} aria-hidden />
                </button>
              ) : 'Private vector search'}
            </h1>
            <span className="gallery-similarity-scope">All folders</span>
            <span className="gallery-similarity-detail">{similarity.embedding}</span>
            <span className="gallery-similarity-detail">Limit {similarity.topK}</span>
            {similarity.minScore != null && (
              <span className="gallery-similarity-detail">Minimum score {similarity.minScore}</span>
            )}
          </div>
        )}
        {collapsedSearch && (
          <button
            type="button"
            className="filter-chip"
            aria-label={`Clear search for “${collapsedSearch.value}”`}
            title={`Clear search for “${collapsedSearch.value}”`}
            onClick={() => clear(collapsedSearch.onClear)}
          >
            <Search size={15} aria-hidden />
            <span className="truncate">{collapsedSearch.value}</span>
            <X size={15} aria-hidden />
          </button>
        )}
        {filterChips.map((chip) => (
          <button
            type="button"
            key={chip.id}
            className="filter-chip"
            {...filterAction(chip)}
            onClick={() => clear(chip.onRemove)}
          >
            {chip.summary
              ? <FilterChipSummary summary={chip.summary} />
              : <span className="truncate">{chip.label}</span>}
            <X size={15} aria-hidden />
          </button>
        ))}
      </div>
      {filterChips.length > 1 && (
        <button type="button" className="gallery-tool" onClick={() => clear(onClearFilters)}>
          {collapsedSearch ? 'Clear filters' : 'Clear all'}
        </button>
      )}
    </div>
  )
}
