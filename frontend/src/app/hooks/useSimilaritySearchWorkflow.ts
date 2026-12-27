import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { api } from '../../api/client'
import { sidecarQueryKey } from '../../api/items'
import { FetchError } from '../../lib/fetcher'
import { LRU } from '../../lib/lru'
import { sanitizePath } from '../../lib/paths'
import type { EmbeddingSearchItem, EmbeddingSearchRequest, Sidecar } from '../../lib/types'
import { useLatestRef } from '../../shared/hooks/useLatestRef'
import { browseEntityStore, type BrowseEntityRequest } from '../model/browseEntityStore'
import { readCompareEntry } from '../routing/compareHistory'
import { readGalleryRoute } from '../routing/hash'
import { similarityKey, type SimilarityLocation } from '../routing/similarity'
import { similarityLocation, type SimilarityState, type SimilarityTarget } from './useSimilarityState'

type UseSimilaritySearchWorkflowParams = {
  similarityState: SimilarityState | null
  setSimilarityState: (target: SimilarityTarget) => void
  selectedPaths: string[]
  setSelectedPaths: Dispatch<SetStateAction<string[]>>
  focusGridCell: (path: string) => void
  bumpRestoreGridToSelectionToken: () => void
  scopePath: string
  sessionResetToken: number
}

type UseSimilaritySearchWorkflowResult = {
  cancelPendingSimilaritySearch: () => void
  clearSimilarity: () => void
  restoreSimilarity: (location: SimilarityLocation, privateSearchId?: string) => boolean
  retrySimilarity: () => void
  handleSimilaritySearch: (payload: EmbeddingSearchRequest) => Promise<boolean>
}

export function similarityOwnerKey(scopePath: string, sessionResetToken: number): string {
  return `${sanitizePath(scopePath)}\u0000${sessionResetToken}`
}

export function isCurrentSimilarityRequest(
  requestOwnerKey: string,
  requestId: number,
  activeOwnerKey: string,
  latestRequestId: number,
): boolean {
  return requestOwnerKey === activeOwnerKey && requestId === latestRequestId
}

export function storeSimilarityResults(
  matches: EmbeddingSearchItem[],
  request: BrowseEntityRequest,
  client: QueryClient,
  startedAt: number,
): string[] {
  // Only the order belongs to this search. Gallery edits still target the
  // shared photo, including results outside the previously loaded folder.
  const items = matches.map(({ row_index, score, ...item }) => {
    // A live edit can arrive before this path has a gallery entity to patch.
    const live = client.getQueryState<Sidecar>(sidecarQueryKey(item.path))
    if (live?.data && live.dataUpdatedAt >= startedAt) {
      item.version = live.data.version
      item.notes = live.data.notes
      item.tags = live.data.tags
      item.star = live.data.star ?? null
    }
    return item
  })
  browseEntityStore.ingest(items, request)
  return items.map((item) => item.path)
}

async function search(
  payload: EmbeddingSearchRequest,
  scopePath: string,
  sessionResetToken: number,
  client: QueryClient,
  current: () => boolean,
  signal: AbortSignal,
): Promise<SimilarityState | null> {
  const request = browseEntityStore.beginRequest('complete')
  const startedAt = Date.now()
  const result = await api.searchEmbeddings(payload, signal)
  // A retired request must not write into the shared gallery entity store.
  if (!current()) return null
  return {
    scopePath: sanitizePath(scopePath),
    sessionResetToken,
    status: 'ready',
    embedding: result.embedding,
    queryPath: payload.query.kind === 'path' ? sanitizePath(payload.query.path) : null,
    topK: payload.top_k ?? 50,
    minScore: payload.min_score ?? null,
    paths: storeSimilarityResults(result.items, request, client, startedAt),
    scores: new Map(result.items.map(item => [item.path, item.score])),
    createdAt: Date.now(),
  }
}

function failureMessage(cause: unknown): string {
  if (!(cause instanceof FetchError)) return 'Check your connection and try again.'
  if (cause.status === 403) return 'You don’t have access to this search.'
  if (cause.status === 404) return 'The image or embedding is unavailable.'
  if (cause.status === 400) return 'Choose an image with an embedding in this column.'
  return ''
}

export function useSimilaritySearchWorkflow({
  similarityState,
  setSimilarityState,
  selectedPaths,
  setSelectedPaths,
  focusGridCell,
  bumpRestoreGridToSelectionToken,
  scopePath,
  sessionResetToken,
}: UseSimilaritySearchWorkflowParams): UseSimilaritySearchWorkflowResult {
  const queryClient = useQueryClient()
  const active = useLatestRef(similarityState)
  // All private searches have the same URL. Store only recent order and
  // scores in this tab, with an opaque ID in history. Never retain a vector.
  const [privateResults] = useState(() => new LRU<string, SimilarityState>(6))
  const similarityPrevSelectionRef = useRef<string[] | null>(null)
  const activeOwnerKey = similarityOwnerKey(scopePath, sessionResetToken)
  const latestOwnerKeyRef = useRef(activeOwnerKey)
  const latestRequestIdRef = useRef(0)
  const manualRequest = useRef<AbortController | null>(null)
  const cancelPendingSimilaritySearch = useCallback(() => {
    latestRequestIdRef.current += 1
    manualRequest.current?.abort()
    manualRequest.current = null
  }, [])
  useLayoutEffect(() => {
    latestOwnerKeyRef.current = activeOwnerKey
    similarityPrevSelectionRef.current = null
    privateResults.clear()
    return cancelPendingSimilaritySearch
  }, [activeOwnerKey, cancelPendingSimilaritySearch, privateResults])

  const clearSimilarity = useCallback(() => {
    cancelPendingSimilaritySearch()
    setSimilarityState(null)
    const prevSelection = similarityPrevSelectionRef.current ?? []
    similarityPrevSelectionRef.current = null
    setSelectedPaths(prevSelection)
    if (prevSelection.length) {
      focusGridCell(prevSelection[0])
      bumpRestoreGridToSelectionToken()
    }
  }, [bumpRestoreGridToSelectionToken, cancelPendingSimilaritySearch, focusGridCell, setSelectedPaths, setSimilarityState])

  const retrySimilarity = useCallback(() => {
    const state = active.current
    if (state?.status === 'failed') setSimilarityState({ ...state, status: 'pending' })
  }, [active, setSimilarityState])

  const present = useCallback((state: SimilarityState, restoring = false) => {
    if (!restoring && similarityKey(similarityLocation(state)) === 'private') {
      const privateSearchId = crypto.getRandomValues(new Uint32Array(4)).join('-')
      state = { ...state, privateSearchId }
      privateResults.set(privateSearchId, state)
    }
    setSimilarityState(state)
    const { paths, queryPath } = state
    // A restored URL owns its seed. A previous history entry can have a
    // different selection even when the user stayed in the same folder.
    if (queryPath) similarityPrevSelectionRef.current ??= [queryPath]
    if (restoring && (readGalleryRoute().imageTarget || readCompareEntry())) return
    const selected = queryPath && paths.includes(queryPath) ? queryPath : paths[0]
    setSelectedPaths(selected ? [selected] : [])
    if (selected) bumpRestoreGridToSelectionToken()
  }, [bumpRestoreGridToSelectionToken, privateResults, setSelectedPaths, setSimilarityState])

  const restoreSimilarity = useCallback((location: SimilarityLocation, privateSearchId?: string) => {
    // Filters and the active tool can change without a new vector search.
    if (similarityKey(location) === similarityKey(similarityLocation(active.current))
        && privateSearchId === active.current?.privateSearchId) return false
    if (!location) {
      clearSimilarity()
      return true
    }
    cancelPendingSimilaritySearch()
    const { folderTarget } = readGalleryRoute()
    if (!active.current && (typeof location === 'string' || location.folder !== folderTarget)) {
      similarityPrevSelectionRef.current = [...selectedPaths]
    }
    const cached = location === 'private' && privateSearchId ? privateResults.get(privateSearchId) : null
    if (cached && cached.scopePath === folderTarget && cached.paths.every(path => browseEntityStore.get(path))) {
      present(cached, true)
    } else {
      setSimilarityState({ restore: location, folder: folderTarget })
    }
    return true
  }, [active, cancelPendingSimilaritySearch, clearSimilarity, present, privateResults, selectedPaths, setSimilarityState])

  useEffect(() => {
    const state = similarityState
    if (state?.status !== 'pending' || !state.queryPath) return
    const controller = new AbortController()
    const current = () => !controller.signal.aborted && active.current === state
    void search({
      embedding: state.embedding,
      query: { kind: 'path', path: state.queryPath },
      top_k: state.topK,
      min_score: state.minScore,
    }, scopePath, sessionResetToken, queryClient, current, controller.signal).then(result => {
      if (result && current()) present(result, true)
    }, (cause: unknown) => {
      if (!current()) return
      setSimilarityState({ ...state, status: 'failed', message: failureMessage(cause) })
    })
    return () => controller.abort()
  }, [active, present, queryClient, scopePath, sessionResetToken, setSimilarityState, similarityState])

  const handleSimilaritySearch = useCallback(async (payload: EmbeddingSearchRequest) => {
    const selectionBeforeRequest = !similarityState && similarityPrevSelectionRef.current === null
      ? [...selectedPaths]
      : null
    const requestId = latestRequestIdRef.current + 1
    latestRequestIdRef.current = requestId
    const controller = new AbortController()
    manualRequest.current?.abort()
    manualRequest.current = controller
    const requestOwnerKey = activeOwnerKey
    const result = await search(payload, scopePath, sessionResetToken, queryClient, () => isCurrentSimilarityRequest(
      requestOwnerKey,
      requestId,
      latestOwnerKeyRef.current,
      latestRequestIdRef.current,
    ), controller.signal)
    if (!result) return false
    if (selectionBeforeRequest !== null && similarityPrevSelectionRef.current === null) {
      similarityPrevSelectionRef.current = selectionBeforeRequest
    }
    present(result)
    return true
  }, [
    activeOwnerKey,
    present,
    queryClient,
    selectedPaths,
    scopePath,
    sessionResetToken,
    similarityState,
  ])

  return {
    cancelPendingSimilaritySearch,
    clearSimilarity,
    restoreSimilarity,
    retrySimilarity,
    handleSimilaritySearch,
  }
}
