import { apiUrl } from '../../api/base'
import { FetchError, fetchJSON } from '../../lib/fetcher'
import type { HealthMode, HealthResponse } from '../../lib/types'
import { deriveAppModeFromHealth, type AppMode } from '../model/appMode'

export type BootHealthState = {
  health: HealthResponse
  mode: AppMode
  healthMode: HealthMode | null
  workspaceId: string
}

export function parseBootHealth(health: HealthResponse): BootHealthState {
  const workspaceId = health?.workspace_id?.trim()
  if (health?.ok !== true || !workspaceId) throw new Error('Workspace unavailable')
  return {
    health,
    mode: deriveAppModeFromHealth(health),
    healthMode: health.mode ?? null,
    workspaceId,
  }
}

export async function requestBootHealth(signal: AbortSignal): Promise<BootHealthState> {
  const read = () => fetchJSON<HealthResponse>(apiUrl('/health'), { signal, timeoutMs: 15_000 }).promise
  // Recover a transient failure before choosing a mode or starting any gallery requests.
  const health = await read().catch((error) => {
    if (signal.aborted || error?.name === 'AbortError') throw error
    if (error instanceof FetchError && error.status < 500) throw error
    return read()
  })
  return parseBootHealth(health)
}
