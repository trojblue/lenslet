import { useEffect, useState } from 'react'
import { api, subscribeHealthRefresh } from '../../api/client'
import { labelPersistenceTracker } from '../../api/labelPersistence'
import type { HealthMode, HealthResponse, LaunchSessionPayload, TableLaunchStatusPayload } from '../../lib/types'
import {
  indexingEquals,
  nextIndexingPollDelayMs,
  normalizeHealthIndexing,
  shouldContinueIndexingPoll,
  type HealthIndexing,
} from './healthIndexing'

const HEALTH_POLL_RUNNING_MS = 1_200
const HEALTH_POLL_RETRY_MS = 3_000
export function createLatestHealthRequestGuard() {
  let latestRequest = 0
  return {
    begin: () => {
      latestRequest += 1
      return latestRequest
    },
    isCurrent: (request: number) => request === latestRequest,
  }
}

export type AppHealthPollingState = {
  persistenceEnabled: boolean
  healthMode: HealthMode | null
  refreshEnabled: boolean
  indexing: HealthIndexing | null
  tableLaunchStatus: TableLaunchStatusPayload | null
  launchSession: LaunchSessionPayload | null
}

function readHealth(health: HealthResponse): AppHealthPollingState {
  return {
    persistenceEnabled: health?.can_write ?? health?.labels?.enabled ?? false,
    healthMode: health?.mode ?? null,
    refreshEnabled: health.refresh?.enabled === true,
    indexing: normalizeHealthIndexing(health?.indexing),
    tableLaunchStatus: health?.table_launch_status ?? null,
    launchSession: health?.launch_session ?? null,
  }
}

export function useAppHealthPolling(initialHealth: HealthResponse): AppHealthPollingState {
  const [state, setState] = useState(() => readHealth(initialHealth))

  useEffect(() => {
    let cancelled = false
    let timerId: number | null = null
    const requestGuard = createLatestHealthRequestGuard()

    const clearPollTimer = () => {
      if (timerId == null) return
      window.clearTimeout(timerId)
      timerId = null
    }

    const schedulePoll = (ms: number) => {
      clearPollTimer()
      timerId = window.setTimeout(() => {
        void pollHealth()
      }, ms)
    }

    function observe(next: HealthResponse) {
      if (next.labels?.persistence) {
        labelPersistenceTracker.observeStatus(next.labels.persistence, 'health')
      }
      const indexing = normalizeHealthIndexing(next.indexing)
      if (shouldContinueIndexingPoll(indexing)) {
        schedulePoll(nextIndexingPollDelayMs(indexing, HEALTH_POLL_RUNNING_MS, HEALTH_POLL_RETRY_MS))
      }
    }

    const pollHealth = async () => {
      const request = requestGuard.begin()
      try {
        const next = await api.getHealth()
        if (cancelled || !requestGuard.isCurrent(request)) return
        const nextState = readHealth(next)
        setState((previous) => ({
          ...nextState,
          indexing: indexingEquals(previous.indexing, nextState.indexing) ? previous.indexing : nextState.indexing,
        }))
        observe(next)
      } catch {
        if (cancelled || !requestGuard.isCurrent(request)) return
        schedulePoll(HEALTH_POLL_RETRY_MS)
      }
    }

    const unsubscribeHealthRefresh = subscribeHealthRefresh(() => {
      void pollHealth()
    })
    observe(initialHealth)
    return () => {
      cancelled = true
      clearPollTimer()
      unsubscribeHealthRefresh()
    }
  }, [initialHealth])

  return state
}
