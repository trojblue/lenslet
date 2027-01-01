import type { BrowseFacetFields, FilterAST } from '../../../lib/types'
import { getCategoricalInFilter, metricFilterKey } from '../../browse/model/filters'

export type FacetDemandKind = 'metric' | 'categorical'

type FacetBatchOwner = {
  resetKey: string
  schemaKey: string
  schemaRevision: number
  startIndex: number
  keys: string[]
}

type GroupOwner = { showAll: boolean; batch: FacetBatchOwner | null }
export type MetricsFacetDemandOwner = Record<FacetDemandKind, GroupOwner>

export type FacetListDemand = {
  showAll: boolean
  schemaRevision: number
  startIndex: number
  visibleKeys: string[]
}

export type MetricsFacetDemand = {
  metric: FacetListDemand
  categorical: FacetListDemand & { selectedKey: string | null }
}

export type MetricsFacetDemandAction =
  | { type: 'select-categorical'; key: string }
  | {
      type: 'set-show-all'
      kind: FacetDemandKind
      showAll: boolean
      schemaRevision: number
      fields: readonly string[]
      selected: string
    }
  | {
      type: 'set-visible-keys'
      kind: FacetDemandKind
      schemaKey: string
      schemaRevision: number
      keys: string[]
    }

export const INITIAL_METRICS_FACET_DEMAND_OWNER: MetricsFacetDemandOwner = {
  metric: { showAll: false, batch: null },
  categorical: { showAll: false, batch: null },
}

const BATCH_SIZE = 24

export function facetViewportBatchKeys(
  keys: readonly string[],
  visibleIndices: readonly number[],
  current: string[] = [],
): string[] {
  if (!visibleIndices.length) return []
  // Retain a centered opening batch until the viewport crosses it. A larger
  // two-batch range can shrink as soon as we leave a scroll boundary.
  if (current.length <= BATCH_SIZE && visibleIndices.every(i => current.includes(keys[i]))) return current
  const batches = new Set(visibleIndices.map((index) => (
    Math.floor(index / BATCH_SIZE) * BATCH_SIZE
  )))
  const next = Array.from(batches)
    .sort((a, b) => a - b)
    .flatMap((start) => keys.slice(start, start + BATCH_SIZE))
  return equalKeys(current, next) ? current : next
}

// Keep one request around the chosen card, including its neighbors on both
// sides. At a batch boundary a top-aligned request would miss the overscan.
export function initialFacetBatchKeys(keys: readonly string[], index = 0): string[] {
  const start = Math.max(0, Math.min(index - BATCH_SIZE / 2, keys.length - BATCH_SIZE))
  return keys.slice(start, start + BATCH_SIZE)
}

export function facetSchemaKey(keys: readonly string[]): string {
  return JSON.stringify(keys)
}

export type FacetDefaults = { metric?: string; categorical?: string }

// Copied views carry the filters without the sender's open tools.
export function filteredFacetKeys(
  filters: FilterAST,
  metricKeys: readonly string[],
  categoricalKeys: readonly string[],
  previous?: FacetDefaults & { filters: FilterAST },
): FacetDefaults {
  let metric: string | undefined
  let categorical: string | undefined
  for (const clause of filters.and) {
    const key = metricFilterKey(clause)
    if (!metric && key && metricKeys.includes(key)) metric = key
    if (!categorical && 'categoricalIn' in clause && categoricalKeys.includes(clause.categoricalIn.key)) {
      categorical = clause.categoricalIn.key
    }
    if (metric && categorical) break
  }
  // Editing a range or clearing a filter can promote a different clause to
  // first place. Keep focus in the current card unless the field is new.
  if (previous?.metric && metricKeys.includes(previous.metric)
      && (!metric || previous.filters.and.some(clause => metricFilterKey(clause) === metric))) {
    metric = previous.metric
  }
  if (previous?.categorical && categoricalKeys.includes(previous.categorical)
      && (!categorical || getCategoricalInFilter(previous.filters, categorical) !== null)) {
    categorical = previous.categorical
  }
  return { metric, categorical }
}

function compatibleBatch(
  batch: FacetBatchOwner | null,
  resetKey: string,
  schemaKey: string,
  revision: number,
): FacetBatchOwner | null {
  return batch && batch.resetKey === resetKey
    && batch.schemaKey === schemaKey && batch.schemaRevision === revision ? batch : null
}

function resolveGroup(
  owner: GroupOwner, resetKey: string, keys: readonly string[], schemaRevision: number,
): FacetListDemand {
  const batch = compatibleBatch(owner.batch, resetKey, facetSchemaKey(keys), schemaRevision)
  return {
    showAll: owner.showAll && keys.length > 1,
    schemaRevision,
    startIndex: batch?.startIndex ?? 0,
    visibleKeys: batch?.keys ?? initialFacetBatchKeys(keys),
  }
}

export function resolveMetricsFacetDemand(
  owner: MetricsFacetDemandOwner,
  resetKey: string,
  metricKeys: readonly string[],
  categoricalKeys: readonly string[],
  schemaRevisions: { metric: number; categorical: number } = { metric: 0, categorical: 0 },
  selectedCategorical?: string,
): MetricsFacetDemand {
  return {
    metric: resolveGroup(owner.metric, resetKey, metricKeys, schemaRevisions.metric),
    categorical: {
      ...resolveGroup(owner.categorical, resetKey, categoricalKeys, schemaRevisions.categorical),
      selectedKey: selectedCategorical && categoricalKeys.includes(selectedCategorical)
        ? selectedCategorical
        : categoricalKeys[0] ?? null,
    },
  }
}

export function resolveMetricsFacetFields(
  demand: MetricsFacetDemand,
  selectedMetric: string | undefined,
  metricKeys: readonly string[],
  categoricalKeys: readonly string[],
): BrowseFacetFields {
  const activeMetric = selectedMetric && metricKeys.includes(selectedMetric)
    ? selectedMetric
    : metricKeys[0]
  const activeCategorical = demand.categorical.selectedKey
    && categoricalKeys.includes(demand.categorical.selectedKey)
    ? demand.categorical.selectedKey
    : categoricalKeys[0]
  return {
    metric_keys: demand.metric.showAll
      ? demand.metric.visibleKeys
      : activeMetric ? [activeMetric] : [],
    categorical_keys: demand.categorical.showAll
      ? demand.categorical.visibleKeys
      : activeCategorical ? [activeCategorical] : [],
  }
}

export function updateMetricsFacetDemandOwner(
  owner: MetricsFacetDemandOwner,
  action: Exclude<MetricsFacetDemandAction, { type: 'select-categorical' }>,
  resetKey: string,
): MetricsFacetDemandOwner {
  const group = owner[action.kind]
  if (action.type === 'set-show-all') {
    if (group.showAll === action.showAll) return owner
    const { fields, selected, schemaRevision, showAll } = action
    const schemaKey = facetSchemaKey(fields)
    // Only a first expansion follows the single-field selector. A compatible
    // list already owns a reading position. After a hard reset while open,
    // that list starts at zero even if no scroll crossed a batch boundary.
    const startIndex = showAll ? Math.max(0, fields.indexOf(selected)) : 0
    const batch = compatibleBatch(group.batch, resetKey, schemaKey, schemaRevision) ?? {
      resetKey, schemaKey, schemaRevision, startIndex,
      keys: initialFacetBatchKeys(fields, startIndex),
    }
    return { ...owner, [action.kind]: { showAll, batch } }
  }
  const { schemaKey, schemaRevision, keys } = action
  const current = compatibleBatch(group.batch, resetKey, schemaKey, schemaRevision)
  if (current && equalKeys(current.keys, keys)) return owner
  const batch = { resetKey, schemaKey, schemaRevision, startIndex: current?.startIndex ?? 0, keys: [...keys] }
  return { ...owner, [action.kind]: { ...group, batch } }
}

function equalKeys(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((key, index) => key === right[index])
}
