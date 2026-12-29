import { useLayoutEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { saveSharedFolder, smartFoldersQuery } from '../../api/views'
import type { SavedView, ViewState } from '../../lib/types'
import {
  buildSmartFolderExport,
  createSavedViewDraft,
  isSmartFolderNoWriteSaveError,
  normalizeSavedView,
  shouldClearActiveSavedView,
  smartFolderSharing,
  type SmartFolderDestination,
} from '../model/smartFolders'
import { downloadBlob } from '../../lib/download'
import { FetchError } from '../../lib/fetcher'

type UseSmartFoldersParams = {
  current: string
  query: string
  retained: boolean
  randomSeed: number
  setRandomSeed: (seed: number) => void
  viewState: ViewState
  setQuery: (query: string) => void
  setViewState: (state: ViewState) => void
  openFolder: (path: string) => void
  onInvalidOrder: () => void
  canWrite: boolean
}

export function useSmartFolders({
  current, query, retained, randomSeed, viewState, setQuery, setRandomSeed, setViewState,
  openFolder, onInvalidOrder, canWrite,
}: UseSmartFoldersParams) {
  const client = useQueryClient()
  const { data, isError, isFetching, refetch } = useQuery(smartFoldersQuery)
  const views = data?.views ?? []
  const [active, setActive] = useState<string | null>(null)
  const attempt = useRef<{ name: string; id: string } | null>(null)
  const navigation = useRef(0)
  const requestedId = shouldClearActiveSavedView(active, views, current, viewState, query, randomSeed)
    ? null : active
  const presentedId = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (!retained) presentedId.current = requestedId
  }, [requestedId, retained])

  async function saveView(
    name: string, destination: SmartFolderDestination,
  ): Promise<'saved' | 'exported' | 'conflict' | 'denied'> {
    if (!data) throw new Error('Smart folders unavailable')
    const draft = createSavedViewDraft(name, views, current, viewState, query, randomSeed)
    if (canWrite && destination === 'workspace') {
      // Keep one ID for retries. Two editors may independently choose names
      // with the same slug, even when their smart folders are distinct.
      if (attempt.current?.name !== name) {
        const id = crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-')
        attempt.current = { name, id }
      }
      const { id } = attempt.current
      const origin = navigation.current
      try {
        await saveSharedFolder(client, { ...draft, id })
        attempt.current = null
        if (origin === navigation.current) setActive(id)
        return 'saved'
      } catch (error) {
        if (error instanceof FetchError && error.status === 409) {
          attempt.current = null
          return 'conflict'
        }
        if (isSmartFolderNoWriteSaveError(error)) return 'denied'
        throw error
      }
    }

    const file = buildSmartFolderExport(draft)
    downloadBlob(new Blob([file.json], { type: file.type }), file.filename)
    return 'exported'
  }

  function activateView(view: SavedView) {
    const state = normalizeSavedView(view.view)
    if (!state) return onInvalidOrder()
    navigation.current++
    setActive(view.id)
    setQuery(view.query ?? '')
    if (view.randomSeed !== undefined) setRandomSeed(view.randomSeed)
    setViewState(state)
    openFolder(view.pool.path)
  }

  return {
    views,
    activeViewId: retained ? presentedId.current : requestedId,
    activateView,
    clearActiveView: () => { navigation.current++; setActive(null) },
    saveView,
    sharing: (destination: SmartFolderDestination) => smartFolderSharing(current, viewState, query, destination),
    canWrite,
    retained,
    loading: isError ? isFetching : !data,
    failed: isError,
    retry: () => void refetch(),
  }
}
