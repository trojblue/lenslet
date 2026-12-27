import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useUnsavedChangesWarning } from '../../../shared/hooks/useUnsavedChangesWarning'
import { rankingApi, rankingConflict } from '../api'
import {
  serializeRanks,
  isBoardComplete,
  moveImageToRank,
  moveImageToRankWithAutoAdvance,
  type RankingBoardState,
} from '../model/board'
import {
  buildSession,
  buildInitialSessions,
  canNavigateNext,
  canNavigatePrev,
  clampInstanceIndex,
  computeDurationMs,
  hasPendingRanks,
  type InstanceSession,
} from '../model/session'
import type {
  RankingDatasetResponse,
  RankingSaveRequest,
} from '../types'

function nowIso(): string {
  return new Date().toISOString()
}

export type MoveRankOptions = {
  autoAdvance?: boolean
  targetInsertIndex?: number
}

export function useRankingSession(canWrite: boolean) {
  const [dataset, setDataset] = useState<RankingDatasetResponse | null>(null)
  const [sessions, setSessions] = useState<Record<string, InstanceSession>>({})
  const [currentIndex, setCurrentIndex] = useState(0)
  const [loading, setLoading] = useState(true)
  const [attempt, setAttempt] = useState(0)
  const [loadError, setLoadError] = useState<string | null>(null)

  const sessionsRef = useRef<Record<string, InstanceSession>>(sessions)

  // A second rank key can arrive before React paints the first move. Advance
  // the event handlers' snapshot and the rendered session in the same step.
  const updateSession = useCallback(
    (instanceId: string, updater: (session: InstanceSession) => InstanceSession) => {
      const previous = sessionsRef.current
      const current = previous[instanceId]
      if (!current) return
      const next = updater(current)
      if (next === current) return
      sessionsRef.current = { ...previous, [instanceId]: next }
      setSessions(sessionsRef.current)
    },
    [],
  )

  useEffect(() => {
    let active = true
    setLoading(true)
    setLoadError(null)
    Promise.all([
      rankingApi.getDataset(),
      rankingApi.getProgress(),
      rankingApi.exportLatest(false),
    ])
      .then(([datasetPayload, progressPayload, exportPayload]) => {
        if (!active) return
        setDataset(datasetPayload)
        sessionsRef.current = buildInitialSessions(datasetPayload, exportPayload.results)
        setSessions(sessionsRef.current)
        setCurrentIndex(
          clampInstanceIndex(progressPayload.resume_instance_index, datasetPayload.instances.length),
        )
        setLoading(false)
      })
      .catch((error) => {
        if (!active) return
        setLoadError(error instanceof Error ? error.message : 'failed to load ranking session')
        setLoading(false)
      })
    return () => {
      active = false
    }
  }, [attempt])

  const instances = dataset?.instances ?? []
  const currentInstance = instances[currentIndex] ?? null
  const currentSession = currentInstance ? sessions[currentInstance.instance_id] ?? null : null
  const currentImageOrder = useMemo(
    () => currentInstance?.images.map((image) => image.image_id) ?? [],
    [currentInstance],
  )
  const hasCompleted = useMemo(() => Object.values(sessions).some((entry) => (
    entry.saveStatus === 'saved' && isBoardComplete(entry.board)
  )), [sessions])
  const unsaved = currentSession != null && hasPendingRanks(currentSession)
  const canGoPrev = !unsaved && canNavigatePrev(currentIndex)
  const canGoNext = !unsaved && (canWrite
    ? canNavigateNext(currentIndex, instances.length, currentSession)
    : currentIndex + 1 < instances.length)

  useEffect(() => {
    if (typeof Image === 'undefined' || !dataset) return
    const nextInstance = dataset.instances[currentIndex + 1]
    if (!nextInstance) return
    for (const image of nextInstance.images.slice(0, 4)) {
      const preload = new Image()
      preload.src = image.url
    }
  }, [dataset, currentIndex])

  useUnsavedChangesWarning(unsaved)

  // Save one snapshot at a time per set. Key presses during a request update
  // the board immediately and are coalesced into the next acknowledged revision.
  const persist = useCallback(async (id: string) => {
    const status = sessionsRef.current[id]?.saveStatus
    if (!canWrite || !status || status === 'saving' || status === 'conflict') return
    updateSession(id, (session) => ({ ...session, saveStatus: 'saving' }))
    while (sessionsRef.current[id].saveStatus === 'saving') {
      const { board, startedAt, saveSeq } = sessionsRef.current[id]
      const payload: RankingSaveRequest = {
        instance_id: id,
        ...serializeRanks(board),
        started_at: startedAt ?? undefined,
        duration_ms: startedAt ? computeDurationMs(startedAt) : 0,
        save_seq: saveSeq + 1,
      }
      try {
        const saved = await rankingApi.save(payload)
        if (saved.save_seq !== payload.save_seq) throw new Error('Couldn’t confirm the saved ranks.')
        updateSession(id, (session) => ({
          ...session,
          saveSeq: saved.save_seq,
          saveStatus: session.board.rankColumns === board.rankColumns ? 'saved' : 'saving',
        }))
      } catch (error) {
        const conflict = rankingConflict(error)
        updateSession(id, (session) => ({
          ...session,
          conflict,
          beforeAdvance: conflict === undefined ? session.beforeAdvance : undefined,
          saveStatus: conflict === undefined ? 'error' : 'conflict',
        }))
      }
    }
  }, [canWrite, updateSession])

  const commitBoard = useCallback((id: string, board: RankingBoardState, beforeAdvance?: RankingBoardState) => {
    const current = sessionsRef.current[id]
    if (board === current.board) return
    const changedRanks = board.rankColumns !== current.board.rankColumns
    updateSession(id, (session) => ({
      ...session,
      board,
      beforeAdvance: session.saveStatus === 'conflict' ? undefined : beforeAdvance,
      startedAt: session.startedAt ?? (changedRanks ? nowIso() : null),
    }))
    if (changedRanks) void persist(id)
  }, [persist, updateSession])

  const moveCurrentImageToRank = useCallback(
    (imageId: string, rankIndex: number | null, options?: MoveRankOptions) => {
      if (!canWrite || !currentInstance) return
      const current = sessionsRef.current[currentInstance.instance_id]
      if (!current) return
      const advance = options?.autoAdvance && rankIndex != null && current.board.unranked.includes(imageId)
      const boardSnapshot = advance
        ? moveImageToRankWithAutoAdvance(
          current.board,
          imageId,
          rankIndex,
          currentImageOrder,
        )
        : moveImageToRank(current.board, imageId, rankIndex, options?.targetInsertIndex)
      commitBoard(currentInstance.instance_id, boardSnapshot, advance ? current.board : undefined)
    },
    [canWrite, commitBoard, currentImageOrder, currentInstance],
  )

  const undoLastRank = useCallback(() => {
    if (!canWrite || !currentInstance) return false
    const id = currentInstance.instance_id
    const { beforeAdvance } = sessionsRef.current[id]
    if (!beforeAdvance) return false
    commitBoard(id, beforeAdvance)
    return true
  }, [canWrite, commitBoard, currentInstance])

  const selectCurrentImage = useCallback(
    (imageId: string) => {
      if (!currentInstance) return
      updateSession(currentInstance.instance_id, (session) => session.board.selectedImageId === imageId
        ? session
        : { ...session, board: { ...session.board, selectedImageId: imageId } })
    },
    [currentInstance, updateSession],
  )

  const retrySave = useCallback(() => {
    if (!currentInstance) return
    const current = sessionsRef.current[currentInstance.instance_id]
    if (current?.saveStatus !== 'error') return
    void persist(currentInstance.instance_id)
  }, [currentInstance, persist])

  const resolveConflict = useCallback((useMine: boolean) => {
    if (!currentInstance) return
    const id = currentInstance.instance_id
    const current = sessionsRef.current[id]
    if (current.saveStatus !== 'conflict') return
    const saved = buildSession(currentInstance, current.conflict)
    updateSession(id, () => useMine
      ? { ...current, saveSeq: saved.saveSeq, saveStatus: 'idle', conflict: undefined }
      : { ...saved, board: { ...saved.board, selectedImageId: current.board.selectedImageId } })
    if (useMine) void persist(id)
  }, [currentInstance, persist, updateSession])

  const switchSet = useCallback((index: number) => {
    if (!currentInstance) return
    const id = currentInstance.instance_id
    const current = sessionsRef.current[id]
    if (hasPendingRanks(current)) return
    if (current.beforeAdvance) updateSession(id, (session) => ({ ...session, beforeAdvance: undefined }))
    setCurrentIndex(index)
  }, [currentInstance, updateSession])

  const goPrev = useCallback(() => {
    if (canGoPrev) switchSet(currentIndex - 1)
  }, [canGoPrev, currentIndex, switchSet])

  const goNext = useCallback(() => {
    if (canGoNext) switchSet(currentIndex + 1)
  }, [canGoNext, currentIndex, switchSet])

  return {
    dataset,
    instances,
    currentIndex,
    currentInstance,
    currentSession,
    currentImageOrder,
    sessionsRef,
    hasCompleted,
    unsaved,
    loading,
    loadError,
    canGoPrev,
    canGoNext,
    goPrev,
    goNext,
    moveCurrentImageToRank,
    undoLastRank,
    retrySave,
    resolveConflict,
    retryLoad: () => setAttempt((value) => value + 1),
    selectCurrentImage,
  }
}
