import { useCallback, useId, useLayoutEffect, useRef } from 'react'
import { ChevronDown, ChevronUp, Star, X } from 'lucide-react'
import type { PendingSidecarEdit } from '../../../api/items'
import { getParentPath } from '../../../lib/paths'
import { finiteMetricValue } from '../../../lib/metrics'
import { getMetricDisplayName } from '../../../lib/metricDisplay'
import { formatBytes } from '../../../lib/util'
import type { MetricDisplayNames, SortSpec, StarRating } from '../../../lib/types'
import type { InspectorWidgetId } from '../model/inspectorWidgetOrder'
import { formatCopyValue, metadataNameOrder } from '../model/metadataCompare'
import { CopyRow } from './CopyRow'
import { InspectorSection } from './InspectorSection'
import { ReviewAction } from './ReviewAction'
import { SkipMetadataValues } from './SkipMetadataValues'

interface BasicsInspectorItem {
  path: string
  size: number
  width: number
  height: number
  mime: string
  source?: string | null
  star?: number | null
  metrics?: Record<string, number | null> | null
  metric_labels?: Record<string, string> | null
}

interface BasicsSectionProps {
  open: boolean
  onToggle: () => void
  multi: boolean
  onFindSimilar?: () => void
  canFindSimilar: boolean
  canWrite: boolean
  star: StarRating | null
  mixedRatings?: boolean
  ratingUnavailable?: boolean
  onSelectStar: (value: StarRating) => void
  ratingReview?: Pick<PendingSidecarEdit, 'conflict' | 'failed'>
  onReviewEdits?: () => void
  onApplyConflict: () => void
  onKeepTheirs: () => void
  currentItem: BasicsInspectorItem | null
  sourceValue: string
  imageColumn?: string | null
  similarityScore?: number
  sortSpec?: SortSpec
  metricDisplayNames?: MetricDisplayNames | null
  copiedField: string | null
  onCopyInfo: (key: string, text: string) => void
  metricsExpanded: boolean
  onToggleMetricsExpanded: () => void
  metricsPreviewLimit: number
  tableFields?: Record<string, unknown> | null
  statusMessage?: string | null
  controlsDisabled?: boolean
  sortableId?: InspectorWidgetId
  sortableEnabled?: boolean
}

function ratingLabel(value: StarRating) {
  return !value ? 'Unrated' : value === 1 ? '1 star' : `${value} stars`
}

function scoreText(value: number) {
  const copyText = String(value)
  // Preserve close scores and exact integer IDs. Keep long floating-point
  // tails in the copy action and its description instead of wrapping a digit.
  if (copyText.length <= 15 || Number.isSafeInteger(value)) return { value: copyText }
  const short = Number(value.toPrecision(13))
  return { value: Number.isFinite(short) ? String(short) : copyText, copyText }
}

function tableFieldText(raw: unknown) {
  if (raw == null) return { value: '' }
  if (typeof raw === 'string' && /^(?:[/\\]|[a-z]:[/\\]|(?:https?|s3):\/\/)[^\r\n]+$/i.test(raw)) {
    return { value: raw, kind: 'path' as const }
  }
  const copyText = formatCopyValue(raw)
  const quoted = typeof raw === 'string' && (!raw.trim() || raw === '—' || raw === 'null')
  return { value: quoted ? JSON.stringify(raw) : copyText, copyText }
}

export function BasicsSection({
  open,
  onToggle,
  multi,
  onFindSimilar,
  canFindSimilar,
  canWrite,
  star,
  mixedRatings = false,
  ratingUnavailable = false,
  onSelectStar,
  ratingReview,
  onReviewEdits,
  onApplyConflict,
  onKeepTheirs,
  currentItem,
  sourceValue,
  imageColumn,
  similarityScore,
  sortSpec,
  metricDisplayNames,
  copiedField,
  onCopyInfo,
  metricsExpanded,
  onToggleMetricsExpanded,
  metricsPreviewLimit,
  tableFields,
  statusMessage = null,
  controlsDisabled = false,
  sortableId,
  sortableEnabled = false,
}: BasicsSectionProps): JSX.Element {
  const metricsId = useId()
  const tableSummaryId = useId()
  const MetricsChevron = metricsExpanded ? ChevronUp : ChevronDown
  const singleItem = !multi && !statusMessage ? currentItem : null
  const highlightKey = sortSpec?.kind === 'metric' ? sortSpec.key : null
  const metrics = Object.entries(singleItem?.metrics ?? {})
    .filter((entry): entry is [string, number] => finiteMetricValue(entry[1]) !== null)
    .sort(([a], [b]) => a === highlightKey ? -1 : b === highlightKey ? 1 : metadataNameOrder.compare(a, b))
  const visibleMetrics = metricsExpanded ? metrics : metrics.slice(0, metricsPreviewLimit)
  const fields = singleItem && tableFields ? Object.entries(tableFields) : []
  const ratingControls = useRef<HTMLDivElement | null>(null)
  const returnToRating = useRef(false)
  const focusedStar = useRef<{ button: HTMLButtonElement; path: string } | null>(null)
  const reviewEdits = canWrite && onReviewEdits
  // Sample focus as the old controls unmount. A delayed retry can fail
  // after the user has already moved on to another field.
  const bindRatingControls = useCallback((row: HTMLDivElement | null) => {
    if (!row) returnToRating.current = !!ratingControls.current?.contains(document.activeElement)
    ratingControls.current = row
  }, [])
  useLayoutEffect(() => {
    // A paged reorder can temporarily disable the same button without
    // unmounting it. Give it back only if the user hasn't moved elsewhere.
    if (controlsDisabled && focusedStar.current) {
      const cancel = () => { focusedStar.current = null }
      const events = new AbortController()
      const options = { capture: true, signal: events.signal }
      document.addEventListener('pointerdown', cancel, options)
      document.addEventListener('focusin', cancel, options)
      return () => events.abort()
    }
    const previous = focusedStar.current
    if (previous && (previous.path !== currentItem?.path || !open || !previous.button.isConnected)) {
      focusedStar.current = null
    } else if (previous && document.activeElement === document.body) {
      previous.button.focus({ preventScroll: true })
    }
    if (!returnToRating.current) return
    returnToRating.current = false
    const row = ratingControls.current
    if (!row || !open || controlsDisabled || document.activeElement !== document.body) return
    const active = row.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ?? row.querySelector('button')
    active?.focus({ preventScroll: true })
  }, [ratingReview, reviewEdits, open, controlsDisabled, currentItem?.path])

  return (
    <InspectorSection
      title="Basics"
      open={open}
      onToggle={onToggle}
      sortableId={sortableId}
      sortableEnabled={sortableEnabled}
      actions={onFindSimilar && canFindSimilar && (
        <button
          type="button"
          className="btn btn-sm"
          onClick={onFindSimilar}
          disabled={controlsDisabled}
          title="Find similar"
        >
          Find similar
        </button>
      )}
    >
      <div className={canWrite || ratingReview ? 'rating-slot' : 'inspector-rows'} data-inspector-conflict-slot="rating">
        {ratingReview ? (
          <div ref={bindRatingControls} key="review" className="rating-conflict" role="alert">
            <span>{ratingReview.conflict ? 'Rating conflict.' : 'Save failed.'}</span>
            <ReviewAction onClick={onApplyConflict} disabled={!canWrite || controlsDisabled}>
              {ratingReview.conflict ? 'Keep mine' : 'Retry save'}
              <span>{ratingLabel(star)}</span>
            </ReviewAction>
            <ReviewAction quiet={!ratingReview.conflict} onClick={onKeepTheirs} disabled={controlsDisabled}>
              {ratingReview.conflict ? 'Keep theirs' : 'Discard'}
              {ratingReview.conflict && <span>{ratingLabel(ratingReview.conflict.star ?? null)}</span>}
            </ReviewAction>
          </div>
        ) : reviewEdits ? (
          <div ref={bindRatingControls} key="blocked" className="inspector-star-row">
            <span className="ui-kv-label inspector-star-label">
              {ratingUnavailable ? 'Unavailable' : mixedRatings ? 'Mixed ratings' : ratingLabel(star)}
            </span>
            <ReviewAction onClick={reviewEdits} disabled={controlsDisabled}>Review edits to rate</ReviewAction>
          </div>
        ) : !canWrite ? (
          <dl className="inspector-static-value select-text">
            <dt className="ui-kv-label">Rating</dt>
            <dd>
              {ratingUnavailable ? 'Unavailable' : mixedRatings ? 'Mixed' : star ? (
                <>
                  {star}<Star size={13} fill="currentColor" aria-hidden />
                  <span className="sr-only">{star === 1 ? ' star' : ' stars'}</span>
                </>
              ) : 'Unrated'}
            </dd>
          </dl>
        ) : (
          <div ref={bindRatingControls} key="stars" className="inspector-star-row" role="group"
            onFocusCapture={({ target }) => {
              if (singleItem && target instanceof HTMLButtonElement) {
                focusedStar.current = { button: target, path: singleItem.path }
              }
            }}
            onBlurCapture={({ target }) => {
              if (!target.matches(':disabled')) focusedStar.current = null
            }}
            aria-label={mixedRatings ? 'Mixed ratings. Rate all selected images' : 'Star rating'}>
            <span className="ui-kv-label inspector-star-label">{mixedRatings ? 'Mixed' : multi ? 'Rate all' : 'Rating'}</span>
            {([1, 2, 3, 4, 5] as const).map((value) => {
              const label = ratingLabel(value)
              return (
                <ReviewAction
                  key={value}
                  className="inspector-star-button"
                  onClick={() => onSelectStar(star === value && !multi ? null : value)}
                  disabled={controlsDisabled}
                  title={`${label} (key ${value})`}
                  aria-label={label}
                  aria-pressed={star === value}
                >
                  <Star size={19} fill={(star ?? 0) >= value ? 'currentColor' : 'none'} strokeWidth={1.6} aria-hidden />
                </ReviewAction>
              )
            })}
            <ReviewAction
              className="inspector-clear"
              disabled={controlsDisabled || (!multi && !star)}
              aria-label="Clear rating"
              title="Clear rating (0)"
              onClick={(event) => {
                // Clear disappears immediately on a single image, even if the save later fails.
                if (!multi && event.currentTarget === document.activeElement) {
                  ratingControls.current?.querySelector('button')?.focus({ preventScroll: true })
                }
                onSelectStar(null)
              }}
            >
              <X size={15} aria-hidden />
            </ReviewAction>
          </div>
        )}
      </div>

      {statusMessage ? (
        <div className="inspector-error" role="alert">{statusMessage}</div>
      ) : singleItem && (
        <div className="inspector-rows">
          {similarityScore != null && (
            <CopyRow
              id="basic:similarity"
              label="Similarity"
              {...scoreText(similarityScore)}
              highlighted
              copied={copiedField === 'similarity'}
              onCopy={(text) => onCopyInfo('similarity', text)}
            />
          )}
          {[
            ...(similarityScore != null ? [['folder', 'Folder', getParentPath(singleItem.path)]] : []),
            ['dimensions', 'Dimensions', singleItem.width && singleItem.height ? `${singleItem.width}×${singleItem.height}` : ''],
            ['size', 'Size', singleItem.size > 0 ? formatBytes(singleItem.size) : ''],
            ['type', 'Type', singleItem.mime],
            ...(imageColumn ? [['imageColumn', 'Image column', imageColumn]] : []),
            ['source', 'Source', sourceValue],
          ].map(([id, label, value]) => (
            <CopyRow
              key={id}
              id={`basic:${id}`}
              label={label}
              kind={id === 'source' || id === 'folder' ? 'path' : undefined}
              value={value}
              copied={copiedField === id}
              onCopy={(text) => onCopyInfo(id, text)}
            />
          ))}
          {metrics.length > 0 && (
            <div className="mt-3" role="group" aria-labelledby={`${metricsId}-heading`}>
              <div className="inspector-metrics-heading">
                <span id={`${metricsId}-heading`} className="ui-subsection-title">Dataset metrics</span>
                {metrics.length > metricsPreviewLimit && (
                  <button
                    type="button"
                    className="inspector-subtoggle"
                    onClick={onToggleMetricsExpanded}
                    aria-expanded={metricsExpanded}
                    aria-controls={metricsId}
                  >
                    {metricsExpanded ? 'Show less' : 'Show more'}
                    <MetricsChevron size={15} aria-hidden />
                  </button>
                )}
              </div>
              <div id={metricsId} className="inspector-field-list inspector-metrics">
                {visibleMetrics.length >= 12 && (
                  <SkipMetadataValues label="Skip dataset metrics" targetId={fields.length ? tableSummaryId : undefined} />
                )}
                {visibleMetrics.map(([key, value]) => {
                  const id = `metric:${key}`
                  const category = singleItem.metric_labels?.[key]
                  const categoryLabel = typeof category === 'string' && category.trim() ? category : null
                  return (
                    <CopyRow
                      key={key}
                      id={id}
                      label={getMetricDisplayName(key, metricDisplayNames)}
                      {...categoryLabel ? { value: categoryLabel } : scoreText(value)}
                      highlighted={highlightKey === key}
                      copied={copiedField === id}
                      onCopy={(text) => onCopyInfo(id, text)}
                    />
                  )
                })}
              </div>
            </div>
          )}
          {fields.length > 0 && (
            <details className="mt-3">
              <summary id={tableSummaryId} className="inspector-table-toggle select-none text-xs text-muted hover:text-text">
                Other table fields ({fields.length})
              </summary>
              <div className="inspector-field-list">
                {fields.length >= 12 && <SkipMetadataValues label="Skip table fields" />}
                {fields.map(([key, raw]) => {
                  const id = `table:${key}`
                  return (
                    <CopyRow
                      key={key}
                      id={id}
                      label={key}
                      {...tableFieldText(raw)}
                      copied={copiedField === id}
                      onCopy={(text) => onCopyInfo(id, text)}
                    />
                  )
                })}
              </div>
            </details>
          )}
        </div>
      )}
    </InspectorSection>
  )
}
