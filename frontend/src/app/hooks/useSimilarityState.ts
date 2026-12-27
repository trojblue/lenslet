import { useMemo, useState } from 'react'
import type { GridStatus } from '../model/loadingState'
import { readSimilarityLocation, type SimilarityLocation } from '../routing/similarity'
import { sanitizePath } from '../../lib/paths'

export type SimilarityState = {
  scopePath: string
  sessionResetToken: number
  status: 'pending' | 'ready' | 'failed' | 'private' | 'invalid'
  privateSearchId?: string
  message?: string
  embedding: string
  queryPath: string | null
  minScore: number | null
  topK: number
  scores: ReadonlyMap<string, number>
  paths: string[]
  createdAt: number
}

export type SimilarityTarget = SimilarityState | {
  restore: NonNullable<SimilarityLocation>
  folder: string
} | null

export function similarityLocation(state: SimilarityState | null): SimilarityLocation {
  if (!state) return null
  if (state.status === 'invalid') return 'invalid'
  if (!state.queryPath) return 'private'
  return {
    folder: state.scopePath, path: state.queryPath, embedding: state.embedding,
    limit: state.topK, minimum: state.minScore,
  }
}

export function resolveActiveSimilarityState(
  target: SimilarityTarget, scopePath: string, generation: number,
): SimilarityState | null {
  if (!target) return null
  const folder = sanitizePath(scopePath)
  if (!('restore' in target)) {
    return target.scopePath === folder && target.sessionResetToken === generation ? target : null
  }
  if (folder !== target.folder) return null
  const location = target.restore
  const route = typeof location === 'object' && location.folder === folder ? location : null
  return {
    scopePath: folder,
    sessionResetToken: generation,
    status: route ? 'pending' : location === 'private' ? 'private' : 'invalid',
    embedding: route?.embedding ?? '',
    queryPath: route?.path ?? null,
    minScore: route?.minimum ?? null,
    topK: route?.limit ?? 0,
    scores: new Map(),
    paths: [],
    createdAt: 0,
  }
}

// A traversal can change both the search and the hash. Bind a request to
// the new folder generation in the first render that sees both changes.
export function useSimilarityState(folder: string, generation: number) {
  const [target, setSimilarityState] = useState<SimilarityTarget>(() => {
    const restore = readSimilarityLocation(window.location.search)
    return restore && { restore, folder }
  })
  const similarityState = useMemo(() => resolveActiveSimilarityState(target, folder, generation), [target, folder, generation])
  const location = useMemo(() => similarityLocation(similarityState), [similarityState])
  return { similarityState, setSimilarityState, location }
}

export function similarityFailure(state: SimilarityState | null): GridStatus | null {
  switch (state?.status) {
    case 'invalid':
      return {
        kind: 'unsupported', showCentered: true,
        title: 'This similarity link is invalid', message: 'Ask for a new link.',
      }
    case 'private':
      return {
        kind: 'unsupported', showCentered: true,
        title: 'This search is private', message: 'Start a new search from the gallery.',
      }
    case 'failed':
      return {
        kind: 'failed', showCentered: true,
        title: 'Couldn’t load similar images', message: state.message ?? '',
      }
    default: return null
  }
}
