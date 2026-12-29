import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { BrowseFacetFields, BrowseWindowProjection, FilterAST, ViewState } from '../../lib/types'
import { BACKEND_BROWSE_PAGE_SIZE } from '../../lib/constants'
import { isRatingClause } from '../../features/browse/model/filters'
import type { LeftTool } from '../layout/sidebarLayout'
import { resolvePanelMetricKeys, resolveSelectedMetricKey } from '../model/appShellSelectors'
import { isDerivedMetricKey } from '../../lib/metrics'
import type { DerivedMetricEvaluation } from '../../features/metrics/model/derivedMetric'
import {
  createDerivedMetricDraft,
  derivedFacetFieldsFromDraft,
  derivedMetricEditorResetToken,
} from '../../features/metrics/model/derivedMetricDraft'
import {
  INITIAL_METRICS_FACET_DEMAND_OWNER,
  facetSchemaKey,
  filteredFacetKeys,
  resolveMetricsFacetDemand,
  resolveMetricsFacetFields,
  updateMetricsFacetDemandOwner,
  type FacetDefaults,
  type MetricsFacetDemandAction,
} from '../../features/metrics/model/facetDemand'

export type PanelRequest = {
  tool: LeftTool
  resetKey: string
  draftKey: string
}

export const EMPTY_PANEL_FIELDS: BrowseFacetFields = { metric_keys: [], categorical_keys: [] }

// A panel change must not replay a paged gallery just to draw charts.
// Keep row values for draft calculations, group overlays and immediate
// rating removals. A single field pair can also use a one-page result.
export function panelRowFields(
  tool: LeftTool,
  fields: BrowseFacetFields,
  filters: FilterAST,
  selectionSize: number,
  filteredTotal?: number,
): BrowseFacetFields {
  if (tool !== 'metrics' || selectionSize > 1 || filters.and.some(isRatingClause)) return fields
  const single = fields.metric_keys.length <= 1 && fields.categorical_keys.length <= 1
  return single && (filteredTotal == null || filteredTotal <= BACKEND_BROWSE_PAGE_SIZE)
    ? fields : EMPTY_PANEL_FIELDS
}

export function projectedPanelFields(fields: BrowseFacetFields, projection: BrowseWindowProjection): boolean {
  return fields.metric_keys.every(key => projection.metric_keys.includes(key))
    && fields.categorical_keys.every(key => projection.categorical_keys.includes(key))
}

function useSchemaRevision(keys: string[]): number {
  const key = facetSchemaKey(keys)
  const [schema, setSchema] = useState({ key, revision: 0 })
  if (schema.key === key) return schema.revision
  const revision = schema.revision + 1
  setSchema({ key, revision })
  return revision
}

// These local defaults never change saved choices or the share URL.
function useFilterDefaults(resetKey: string, filters: FilterAST, metrics: string[], categories: string[]) {
  const last = useRef<FacetDefaults & { resetKey: string; filters: FilterAST }>()
  const previous = last.current?.resetKey === resetKey ? last.current : undefined
  const { metric, categorical } = filteredFacetKeys(filters, metrics, categories, previous)
  useLayoutEffect(() => {
    last.current = { resetKey, filters, metric, categorical }
  }, [resetKey, filters, metric, categorical])
  return { metric, categorical }
}

export function derivedPanelFields(
  score: DerivedMetricEvaluation,
  editedFields?: BrowseFacetFields,
): BrowseFacetFields {
  const inputs = score.metricKeys.filter((key) => !isDerivedMetricKey(key))
  const draft = editedFields ?? derivedFacetFieldsFromDraft(createDerivedMetricDraft(score.spec, inputs))
  return {
    metric_keys: draft.metric_keys.filter((key) => inputs.includes(key)),
    categorical_keys: draft.categorical_keys.filter((key) => score.categoricalKeys.includes(key)),
  }
}

// Resolve card demand before the first request, including the default
// choice before a user has opened either selector.
export function usePanelFields(
  { tool, resetKey, draftKey }: PanelRequest,
  view: ViewState,
  score: DerivedMetricEvaluation,
) {
  const { categoricalKeys } = score
  const metricKeys = useMemo(() => resolvePanelMetricKeys(score, view), [score, view])
  const [owner, setOwner] = useState(INITIAL_METRICS_FACET_DEMAND_OWNER)
  const [edited, setEdited] = useState<{ key: string; fields: BrowseFacetFields } | null>(null)
  const editorKey = derivedMetricEditorResetToken(score, draftKey)
  if (edited && edited.key !== editorKey) setEdited(null)
  const metricRevision = useSchemaRevision(metricKeys)
  const categoricalRevision = useSchemaRevision(categoricalKeys)
  const filtered = useFilterDefaults(resetKey, view.filters, metricKeys, categoricalKeys)
  const selectedMetric = resolveSelectedMetricKey(view.selectedMetric ?? filtered.metric, metricKeys, score.key, view.sort)
  const selectedCategorical = view.selectedCategorical ?? filtered.categorical
  const metricsFacetDemand = useMemo(() => resolveMetricsFacetDemand(
    owner, resetKey, metricKeys, categoricalKeys,
    { metric: metricRevision, categorical: categoricalRevision },
    selectedCategorical,
  ), [owner, resetKey, metricKeys, categoricalKeys, metricRevision, categoricalRevision, selectedCategorical])
  const handleDerivedFacetFieldsChange = useCallback((fields: BrowseFacetFields) => {
    setEdited({ key: editorKey, fields })
  }, [editorKey])
  const handleMetricsFacetDemandAction = useCallback((
    action: Exclude<MetricsFacetDemandAction, { type: 'select-categorical' }>,
  ) => {
    setOwner((current) => updateMetricsFacetDemandOwner(current, action, resetKey))
  }, [resetKey])
  const panelFacetFields = useMemo(() => {
    if (tool === 'folders') return EMPTY_PANEL_FIELDS
    const fields = tool === 'derived'
      ? derivedPanelFields(score, edited?.key === editorKey ? edited.fields : undefined)
      : resolveMetricsFacetFields(metricsFacetDemand, selectedMetric, metricKeys, categoricalKeys)
    return {
      metric_keys: [...new Set(fields.metric_keys)].sort(),
      categorical_keys: [...new Set(fields.categorical_keys)].sort(),
    }
  }, [categoricalKeys, edited, editorKey, metricKeys, metricsFacetDemand, score, selectedMetric, tool])

  return {
    handleDerivedFacetFieldsChange,
    handleMetricsFacetDemandAction,
    metricKeys,
    metricsFacetDemand,
    panelFacetFields,
    selectedMetric,
  }
}
