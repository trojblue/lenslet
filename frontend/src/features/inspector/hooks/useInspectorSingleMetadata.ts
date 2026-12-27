import { useCallback, useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { metadataErrorMessage, metadataQuery } from './metadataRequestGuards'
import type { MetadataRecord, MetadataState } from './useInspectorMetadataTypes'

type UseInspectorSingleMetadataParams = {
  path: string | null
  autoloadMetadata: boolean
  scopeKey?: string
}

export type SingleMetadataSnapshot = {
  contextKey: string | null
  metaRaw: MetadataRecord
  metaError: string | null
  metaState: MetadataState
  showPilInfo: boolean
}

type SingleMetadataView = Omit<SingleMetadataSnapshot, 'contextKey'>

export const METADATA_LOADING_COPY_DELAY_MS = 1_000

export function useMetadataLoadingCopy(pendingKey: string | null): boolean {
  const [visibleKey, setVisibleKey] = useState<string | null>(null)
  useEffect(() => {
    setVisibleKey(null)
    if (!pendingKey) return
    const timer = window.setTimeout(() => {
      setVisibleKey(pendingKey)
    }, METADATA_LOADING_COPY_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [pendingKey])
  return pendingKey !== null && visibleKey === pendingKey
}

export function projectSingleMetadataSnapshot(
  snapshot: SingleMetadataSnapshot,
  activeContextKey: string | null,
  autoloadMetadata = false,
): SingleMetadataView {
  const { contextKey, ...view } = snapshot
  if (contextKey !== activeContextKey) {
    return {
      metaRaw: null,
      metaError: null,
      metaState: autoloadMetadata && activeContextKey ? 'loading' : 'idle',
      showPilInfo: false,
    }
  }
  if (autoloadMetadata && activeContextKey && view.metaState === 'idle') {
    view.metaState = 'loading'
  }
  return view
}

export function useInspectorSingleMetadata({
  path,
  autoloadMetadata,
  scopeKey = 'default',
}: UseInspectorSingleMetadataParams) {
  const activeKey = path ? JSON.stringify([scopeKey, path]) : null
  const [contextKey, setContextKey] = useState(activeKey)
  const [showPilInfo, setShowPilInfo] = useState(false)
  if (contextKey !== activeKey) {
    setContextKey(activeKey)
    setShowPilInfo(false)
  }

  const { data, error, isFetching, refetch } = useQuery(metadataQuery(scopeKey, path ?? '', autoloadMetadata))
  const fetchMetadata = useCallback(async () => {
    if (path) await refetch({ cancelRefetch: false })
  }, [path, refetch])
  const projected = projectSingleMetadataSnapshot({
    contextKey,
    metaRaw: error ? null : data ?? null,
    metaError: error ? metadataErrorMessage(error) : null,
    metaState: isFetching ? 'loading' : error ? 'error' : data ? 'loaded' : 'idle',
    showPilInfo,
  }, activeKey, autoloadMetadata)
  return {
    ...projected,
    setShowPilInfo,
    fetchMetadata,
  }
}
