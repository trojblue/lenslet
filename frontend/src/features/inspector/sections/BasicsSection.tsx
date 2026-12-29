import { useCallback, useId, useLayoutEffect, useRef } from 'react'
import { ChevronDown, Star, X } from 'lucide-react'
import type { PendingSidecarEdit } from '../../../api/items'
import { hasActiveShortcutPopup, ratingShortcutValue } from '../../../lib/keyboard'
import { getParentPath } from '../../../lib/paths'
import { finiteMetricValue } from '../../../lib/metrics'
import { getMetricDisplayName } from '../../../lib/metricDisplay'
import { formatBytes } from '../../../lib/util'
import type { MetricDisplayNames, ScoreProjectionStatus, StarRating } from '../../../lib/types'
import type { InspectorWidgetId } from '../model/inspectorWidgetOrder'
import { formatCopyValue, metadataNameOrder } from '../model/metadataCompare'
import { CopyRow } from './CopyRow'
import { InspectorSection } from './InspectorSection'
import { ReviewAction, type ReadDecision } from './ReviewAction'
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
  onSelectStar: (value: StarRating, origin?: 'shortcut') => boolean | void
  ratingReview?: Pick<PendingSidecarEdit, 'conflict' | 'failed' | 'recovered'>
  onReviewEdits?: () => void
  readDecision: ReadDecision
  onApplyConflict: () => void
  onKeepTheirs: () => void
  currentItem: BasicsInspectorItem | null
  sourceValue: string
  imageColumn?: string | null
  similarityScore?: number
  activeMetric?: { key: string; missing: boolean }
  scoreProjection?: { key: string; status: ScoreProjectionStatus }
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

function tableFieldText(raw: unknown) {
  if (raw == null) return { value: '' }
  if (typeof raw === 'string' && /^(?:[/\\]|[a-z]:[/\\]|(?:https?|s3):\/\/)[^\r\n]+$/i.test(raw)) {
    return { value: raw, kind: 'path' as const }
  }
  const copyText = formatCopyValue(raw)
  const quoted = typeof raw === 'string' && (!raw.trim() || raw === '—' || raw === 'null')
  return { value: quoted ? JSON.stringify(raw) : copyText, copyText }
}

const metricStatus = { missing: 'Missing', pending: '—', error: 'Unavailable', excluded: 'Outside results' }

function metricRows(
  item: BasicsInspectorItem | null,
  active: BasicsSectionProps['activeMetric'],
  projection: BasicsSectionProps['scoreProjection'],
) {
  const rows: [string, number | keyof typeof metricStatus][] = []
  if (!item) return rows
  // A previous score may stay visible during lookup, but never once the
  // result rules this photo out of the scored population.
  const retain = projection?.status === 'pending' && finiteMetricValue(item.metrics?.[projection.key]) !== null
  const unresolved = retain ? undefined : projection
  for (const [key, raw] of Object.entries(item.metrics ?? {})) {
    const value = finiteMetricValue(raw)
    if (value !== null && key !== unresolved?.key) rows.push([key, value])
  }
  if (unresolved) rows.push([unresolved.key, unresolved.status])
  if (active?.missing && active.key !== projection?.key && finiteMetricValue(item.metrics?.[active.key]) === null) {
    rows.push([active.key, 'missing'])
  }
  return rows.sort(([a], [b]) =>
    a === active?.key ? -1 : b === active?.key ? 1 : metadataNameOrder.compare(a, b))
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
  readDecision,
  onApplyConflict,
  onKeepTheirs,
  currentItem,
  sourceValue,
  imageColumn,
  similarityScore,
  activeMetric,
  scoreProjection,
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
  const singleItem = !multi && !statusMessage ? currentItem : null
  const metrics = metricRows(singleItem, activeMetric, scoreProjection)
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
          <div ref={bindRatingControls} key="review" className="rating-conflict" role={ratingReview.recovered ? 'status' : 'alert'}>
            <span>{ratingReview.recovered ? 'Recovered' : ratingReview.conflict ? 'Rating conflict.' : 'Save failed.'}</span>
            <ReviewAction data-resolve-edit readDecision={readDecision} onClick={onApplyConflict} disabled={!canWrite || controlsDisabled}>
              {ratingReview.recovered ? 'Save rating' : ratingReview.conflict ? 'Keep mine' : 'Retry save'}
              <span>{ratingLabel(star)}</span>
            </ReviewAction>
            <ReviewAction data-resolve-edit readDecision={readDecision} quiet={!ratingReview.conflict} onClick={onKeepTheirs} disabled={controlsDisabled}>
              {ratingReview.conflict ? 'Keep theirs' : 'Discard'}
              {ratingReview.conflict && <span>{ratingLabel(ratingReview.conflict.star ?? null)}</span>}
            </ReviewAction>
          </div>
        ) : reviewEdits ? (
          <div ref={bindRatingControls} key="blocked" className="inspector-star-row">
            <span className="ui-kv-label inspector-star-label">
              {ratingUnavailable ? 'Unavailable' : mixedRatings ? 'Mixed ratings' : ratingLabel(star)}
            </span>
            <ReviewAction readDecision={readDecision} onClick={reviewEdits} disabled={controlsDisabled}>Review edits to rate</ReviewAction>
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
          <div ref={bindRatingControls} key="stars" className="inspector-star-row" role="group" data-image-rating
            onKeyDown={(event) => {
              const value = ratingShortcutValue(event)
              if (value === undefined || event.defaultPrevented || event.nativeEvent.isComposing
                || event.nativeEvent.keyCode === 229 || controlsDisabled || hasActiveShortcutPopup()) return
              event.preventDefault()
              if (event.repeat) return
              // Keep the advertised digits usable after a click, with the
              // same visibility checks as rating from the gallery or viewer.
              if ((mixedRatings || value !== star) && !onSelectStar(value, 'shortcut')) return
              const target = event.currentTarget.querySelector<HTMLButtonElement>(`[aria-keyshortcuts="${value ?? 1}"]`)
              target?.focus({ preventScroll: true })
            }}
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
                  readDecision={readDecision}
                  key={value}
                  className="inspector-star-button"
                  onClick={() => onSelectStar(star === value && !multi ? null : value)}
                  disabled={controlsDisabled}
                  title={`${label} (key ${value})`}
                  aria-label={label}
                  aria-keyshortcuts={String(value)}
                  aria-pressed={star === value}
                >
                  <Star size={19} fill={(star ?? 0) >= value ? 'currentColor' : 'none'} strokeWidth={1.6} aria-hidden />
                </ReviewAction>
              )
            })}
            <ReviewAction
              readDecision={readDecision}
              className="inspector-clear"
              disabled={controlsDisabled || (!multi && !star)}
              aria-label="Clear rating"
              aria-keyshortcuts="0"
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
              value={String(similarityScore)}
              kind="score"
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
                    <ChevronDown className="disclosure-caret" size={15} aria-hidden />
                  </button>
                )}
              </div>
              <div id={metricsId} className="inspector-field-list inspector-metrics">
                {visibleMetrics.length >= 12 && (
                  <SkipMetadataValues label="Skip dataset metrics" targetId={fields.length ? tableSummaryId : undefined} />
                )}
                {visibleMetrics.map(([key, value]) => {
                  const id = `metric:${key}`
                  const measured = typeof value === 'number'
                  const category = measured ? singleItem.metric_labels?.[key] : null
                  const categoryLabel = typeof category === 'string' && category.trim() ? category : null
                  return (
                    <CopyRow
                      key={key}
                      id={id}
                      label={getMetricDisplayName(key, metricDisplayNames)}
                      value={measured ? categoryLabel ?? String(value) : metricStatus[value]}
                      kind={categoryLabel ? undefined : 'score'}
                      highlighted={activeMetric?.key === key}
                      busy={value === 'pending'}
                      copied={copiedField === id}
                      onCopy={measured ? (text) => onCopyInfo(id, text) : null}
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
