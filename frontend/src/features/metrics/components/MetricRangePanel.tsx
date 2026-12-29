import { useCallback, useMemo } from 'react'
import type { MetricFilter, MetricDisplayNames, ScoreProjectionStatus } from '../../../lib/types'
import { isDerivedMetricKey } from '../../../lib/metrics'
import { getMetricDisplayName } from '../../../lib/metricDisplay'
import type { FacetResultKey } from '../model/facetPresentation'
import {
  collectMetricCategoriesByKey,
  collectMetricValuesByKey,
  getMetricCategories,
  getMetricValues,
  metricHistogramFromFacet,
  type MetricValuesByKey,
} from '../model/metricValues'
import FacetPanel, { useFacetSource, type FacetPanelProps } from './FacetPanel'
import MetricCategoryCard from './MetricCategoryCard'
import MetricHistogramCard, { useRangeEdits } from './MetricHistogramCard'

interface MetricRangePanelProps extends FacetPanelProps {
  metricKeys: string[]
  metricDisplayNames?: MetricDisplayNames | null
  selectedValuesByKey?: MetricValuesByKey | null
  scoreStatus?: ScoreProjectionStatus
  validScoreKey?: string | null
  resultCount?: number | null
  selectedMetric?: string
  resultKey?: FacetResultKey
  onSelectMetric: (key: string) => void
  onChangeRange: (key: string, range: MetricFilter) => void
}

const EMPTY_VALUES_BY_KEY: MetricValuesByKey = new Map()

export default function MetricRangePanel(props: MetricRangePanelProps) {
  const {
    active = true, items, metricKeys, metricDisplayNames, facets = null, populationItemsComplete = true,
    selectedItems, selectionSize = selectedItems?.length, selectedValuesByKey, scoreStatus, validScoreKey,
    resultCount, selectedMetric, demand, presentationResetKey = 'default', filters, onChangeRange,
  } = props
  const edits = useRangeEdits(filters, presentationResetKey, demand.schemaRevision)
  const { requested, scopedKeys, filtered, sourceFor } = useFacetSource(props, {
    group: 'metrics', keys: metricKeys, selected: selectedMetric,
    collect: collectMetricCategoriesByKey, read: getMetricCategories,
  })
  const populationValuesByKey = useMemo(
    () => populationItemsComplete && scopedKeys.length
      ? collectMetricValuesByKey(items, scopedKeys)
      : EMPTY_VALUES_BY_KEY,
    [items, populationItemsComplete, scopedKeys],
  )
  const filteredValuesByKey = useMemo(() => {
    if (!scopedKeys.length || !Array.isArray(filtered)) return EMPTY_VALUES_BY_KEY
    if (populationItemsComplete && filtered === items) return populationValuesByKey
    return collectMetricValuesByKey(filtered, scopedKeys)
  }, [filtered, items, populationItemsComplete, populationValuesByKey, scopedKeys])

  const resolve = useCallback((key: string) => {
    const populationHistogram = active ? metricHistogramFromFacet(facets?.metrics[key]?.histogram) : null
    const populationValues = getMetricValues(populationValuesByKey, key)
    const source = sourceFor(key, {
      hasHistogram: populationHistogram !== null,
      hasValues: populationValues.length > 0,
    })
    const { options: categories, scope, queryState } = source
    const filteredHistogram = filtered === facets ? populationHistogram
      : !active || Array.isArray(filtered) ? null : metricHistogramFromFacet(filtered?.metrics[key]?.histogram)
    // Empty populations have no bins to request for the matching overlay.
    if (!filtered && queryState === 'settled' && scope?.population != null && resultCount != null
      && !categories.length && !populationHistogram && !populationValues.length) {
      scope.filtered = resultCount
    }
    return {
      key,
      state: source.state,
      value: {
        categories,
        filteredHistogram,
        filteredValues: getMetricValues(filteredValuesByKey, key),
        label: getMetricDisplayName(key, metricDisplayNames),
        populationHistogram,
        populationValues: source.remote ? [] : populationValues,
        // An invalid linked formula is not missing data.
        scope: isDerivedMetricKey(key) && key !== validScoreKey ? undefined : scope,
      },
    }
  }, [
    active, facets, filtered, filteredValuesByKey, metricDisplayNames,
    populationValuesByKey, resultCount, sourceFor, validScoreKey,
  ])

  return (
    <FacetPanel
      panel={props}
      kind="metric"
      keys={metricKeys}
      names={metricDisplayNames}
      requested={requested}
      scopedKeys={scopedKeys}
      onSelect={props.onSelectMetric}
      resolve={resolve}
      renderCard={({ key, state, value }, title, positions) => {
        const scoreIssue = isDerivedMetricKey(key) && scoreStatus
        const shared = {
          metricKey: key, metricLabel: value.label, state, title, scope: value.scope,
          filters, onChangeRange, selectionSize, embedded: true,
        }
        return value.categories.length ? (
          <MetricCategoryCard
            key={key}
            {...shared}
            positions={positions}
            selectedItems={selectedItems}
            categories={value.categories}
          />
        ) : (
          <MetricHistogramCard
            key={key}
            {...shared}
            edits={edits}
            populationValues={value.populationValues}
            filteredValues={value.filteredValues}
            filteredHistogram={value.filteredHistogram}
            populationHistogram={value.populationHistogram}
            selectionSize={scoreIssue || selectionSize}
            selectedValues={scoreIssue ? [] : getMetricValues(selectedValuesByKey ?? EMPTY_VALUES_BY_KEY, key)}
          />
        )
      }}
    />
  )
}
