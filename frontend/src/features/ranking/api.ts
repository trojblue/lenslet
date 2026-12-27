import { apiUrl, workspaceResourceUrl } from '../../api/base'
import { FetchError, fetchJSON } from '../../lib/fetcher'
import type {
  RankingDatasetResponse,
  RankingExportEntry,
  RankingExportResponse,
  RankingProgressResponse,
  RankingSaveRequest,
  RankingSaveResponse,
} from './types'

function rankUrl(path: string): string {
  return apiUrl(`/rank${path}`)
}

export function rankingConflict(error: unknown): RankingExportEntry | null | undefined {
  if (!(error instanceof FetchError) || error.status !== 409) return undefined
  const body = error.body as { error?: string, current?: RankingExportEntry | null } | null
  return body?.error === 'ranking_changed' ? body.current : undefined
}

export const rankingApi = {
  getDataset: async (): Promise<RankingDatasetResponse> => {
    const dataset = await fetchJSON<RankingDatasetResponse>(rankUrl('/dataset')).promise
    for (const instance of dataset.instances) {
      for (const image of instance.images) image.url = workspaceResourceUrl(image.url)
    }
    return dataset
  },

  getProgress: (): Promise<RankingProgressResponse> => {
    return fetchJSON<RankingProgressResponse>(rankUrl('/progress')).promise
  },

  exportLatest: (completedOnly = false): Promise<RankingExportResponse> => {
    const suffix = completedOnly ? '?completed_only=true' : ''
    return fetchJSON<RankingExportResponse>(rankUrl(`/export${suffix}`)).promise
  },

  save: (payload: RankingSaveRequest): Promise<RankingSaveResponse> => {
    return fetchJSON<RankingSaveResponse>(rankUrl('/save'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).promise
  },
}
