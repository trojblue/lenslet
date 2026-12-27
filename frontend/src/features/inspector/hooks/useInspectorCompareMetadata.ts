import { useState } from 'react'
import { useQueries } from '@tanstack/react-query'
import { compareImageLabel } from '../model/metadataCompare'
import { metadataErrorMessage, metadataQuery, type CompareMetadataTargets } from './metadataRequestGuards'
import { useMetadataLoadingCopy } from './useInspectorSingleMetadata'
import type { MetadataState } from './useInspectorMetadataTypes'

type CompareRecord = Record<string, unknown>
type CompareResult = {
  data?: CompareRecord
  error: unknown
}

interface CompareSnapshot {
  scopeKey: string
  targets: CompareMetadataTargets
  records: Record<string, CompareRecord>
  error: string | null
}

interface UseInspectorCompareMetadataParams {
  compareReady: boolean
  targets: CompareMetadataTargets
  selectedPaths: readonly string[]
  scopeKey: string
  requestKey: string
  waitForGallery: boolean
  enabled: boolean
}

const EMPTY_RECORDS: CompareSnapshot['records'] = {}

// Do not publish partial results or pair a new column heading with an older
// value. Rows, order and the six-image limit notice change together.
export function selectCompareSnapshot(
  previous: CompareSnapshot | null,
  scopeKey: string,
  targets: CompareMetadataTargets,
  results: readonly CompareResult[],
  pending: boolean,
): CompareSnapshot | null {
  const { paths, truncatedCount } = targets
  if (paths.length < 2) return null
  const current = previous?.scopeKey === scopeKey ? previous : null
  if (pending) return current
  const failed = results.findIndex((result) => result.error || !result.data)
  const error = failed < 0 ? null : `${compareImageLabel(paths[failed], paths)}\n${metadataErrorMessage(results[failed].error)}`
  if (current && current.error === error && current.targets.truncatedCount === truncatedCount
    && current.targets.paths.length === paths.length
    && paths.every((path, i) => path === current.targets.paths[i]
      && (error || current.records[path] === results[i].data))) {
    return current
  }
  const records = error ? EMPTY_RECORDS : Object.fromEntries(paths.map((path, i) => [path, results[i].data!]))
  return { scopeKey, targets, records, error }
}

export function useInspectorCompareMetadata({
  compareReady,
  targets,
  selectedPaths,
  scopeKey,
  requestKey,
  waitForGallery,
  enabled,
}: UseInspectorCompareMetadataParams) {
  const active = compareReady && targets.paths.length >= 2
  // A hidden panel retains its last complete presentation. Its observers
  // must still release any image the user has removed from the selection.
  const paths = active ? targets.paths.filter((path) => selectedPaths.includes(path)) : []
  const selectionChanged = active && paths.length !== targets.paths.length
  const results = useQueries({
    queries: paths.map((path) => metadataQuery(requestKey, path, enabled)),
  })
  const pending = waitForGallery || selectionChanged || results.some((result) => result.isPending || result.isFetching)
  const [stored, setStored] = useState<CompareSnapshot | null>(null)
  const [compareIncludePilInfo, setCompareIncludePilInfo] = useState(false)
  const presented = active ? selectCompareSnapshot(stored, scopeKey, targets, results, pending) : null
  if (stored !== presented) setStored(presented)
  if (compareIncludePilInfo && (!active || stored?.scopeKey !== scopeKey)) {
    setCompareIncludePilInfo(false)
  }
  const compareMetaState: MetadataState = !active ? 'idle'
    : !presented ? 'loading'
      : presented.error ? 'error' : 'loaded'
  const showCompareLoadingCopy = useMetadataLoadingCopy(
    enabled && pending && !selectionChanged ? JSON.stringify([requestKey, paths]) : null,
  )
  const reloadCompareMetadata = () => {
    if (!enabled || pending) return
    for (const result of results) void result.refetch({ cancelRefetch: false })
  }
  return {
    compareMetaState,
    compareMetaPending: pending,
    showCompareLoadingCopy,
    compareMetaError: presented?.error ?? null,
    compareMetaByPath: presented?.records ?? EMPTY_RECORDS,
    presentedCompareTargets: presented?.targets ?? targets,
    compareIncludePilInfo,
    setCompareIncludePilInfo,
    reloadCompareMetadata,
  }
}
