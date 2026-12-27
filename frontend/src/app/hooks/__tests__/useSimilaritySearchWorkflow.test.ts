import { QueryClient } from '@tanstack/react-query'
import { describe, expect, it } from 'vitest'
import * as annotations from '../../../api/items'
import { applyFilterAst } from '../../../features/browse/model/filters'
import { createRatingsExport } from '../../../features/ratings/services/exportRatings'
import type { EmbeddingSearchItem, Sidecar } from '../../../lib/types'
import { buildStarCounts } from '../../model/appShellSelectors'
import { browseEntityStore } from '../../model/browseEntityStore'
import { resolveActiveSimilarityState, similarityFailure, similarityLocation } from '../useSimilarityState'
import {
  isCurrentSimilarityRequest,
  similarityOwnerKey,
  storeSimilarityResults,
} from '../useSimilaritySearchWorkflow'

describe('similarity search ownership', () => {
  const route = { folder: '/Lake', path: '/Coast/seed.jpg', embedding: 'vision', limit: 12, minimum: 0.5 }

  it('binds a restored request before paint and retires results across folder and session boundaries', () => {
    const target = { restore: route, folder: route.folder }
    const pending = resolveActiveSimilarityState(target, '/Lake', 2)!
    expect(pending).toMatchObject({ status: 'pending', queryPath: route.path, topK: 12, minScore: 0.5 })
    expect(similarityLocation(pending)).toEqual(route)
    expect(similarityFailure(pending)).toBeNull()
    const ready = { ...pending, status: 'ready' as const }
    expect(resolveActiveSimilarityState(ready, '/Lake/', 2)).toBe(ready)
    expect(resolveActiveSimilarityState(ready, '/Coast', 2)).toBeNull()
    expect(resolveActiveSimilarityState(ready, '/Lake', 3)).toBeNull()
    expect(resolveActiveSimilarityState(target, '/Coast', 2)).toBeNull()
    expect(similarityLocation({ ...ready, queryPath: null })).toBe('private')
  })

  it('keeps unavailable links distinct from an empty search and a failed, retryable request', () => {
    for (const restore of ['private', 'invalid', { ...route, folder: '/Other' }] as const) {
      const state = resolveActiveSimilarityState({ restore, folder: '/Lake' }, '/Lake', 2)!
      expect(state.queryPath).toBeNull()
      expect(similarityFailure(state)).toMatchObject({ kind: 'unsupported', showCentered: true })
    }
    const pending = resolveActiveSimilarityState({ restore: route, folder: '/Lake' }, '/Lake', 2)!
    const failed = { ...pending, status: 'failed' as const, message: 'Check your connection.' }
    expect(similarityFailure(failed)).toMatchObject({ kind: 'failed', message: failed.message })
    expect(similarityLocation(failed)).toEqual(route)
    expect(similarityFailure({ ...pending, status: 'ready', paths: [] })).toBeNull()
  })

  it('filters and exports ranked hits across folders while preserving newer edits', async () => {
    const seed: EmbeddingSearchItem = {
      row_index: 3, score: 1, path: '/Lake/seed.jpg', name: 'seed.jpg', mime: 'image/jpeg',
      width: 900, height: 650, size: 30, has_thumbnail: true, has_metadata: true, star: 1,
      metrics: { sharpness: 81.71 }, categoricals: { lighting: 'soft' },
    }
    const other = {
      ...seed, row_index: 0, score: 0.9, path: '/Coast/waves.jpg', name: 'waves.jpg',
      width: 1000, height: 820, metrics: { sharpness: 70.07 },
    }
    const { path } = seed
    const client = new QueryClient()
    try {
      browseEntityStore.ingest([{ ...seed, metrics: { obsolete: 1 } }])
      const request = browseEntityStore.beginRequest('complete')
      browseEntityStore.patch({ path, star: 4, notes: 'Keep', tags: ['favorite'], metrics: { review: 5 } })
      const paths = storeSimilarityResults([seed, other], request, client, Date.now())
      const items = paths.map((key) => browseEntityStore.get(key)!)
      expect(paths).toEqual([path, other.path])
      expect(items[0]).toMatchObject({ notes: 'Keep', tags: ['favorite'] })
      expect(items[0].metrics).toEqual({ sharpness: 81.71, review: 5 })
      expect(items[1]).not.toHaveProperty('score')
      expect(buildStarCounts(items)).toMatchObject({ 1: 1, 4: 1 })
      const exported = createRatingsExport('json')
      exported.append(items)
      expect(JSON.parse(await exported.blob().text())).toMatchObject([
        { path, width: 900, height: 650, star: 4, notes: 'Keep', tags: ['favorite'] },
        { path: other.path, width: 1000, height: 820, star: 1, size: 30 },
      ])
      expect(applyFilterAst(items, { and: [
        { widthCompare: { op: '>=', value: 20 } },
        { metricRange: { key: 'sharpness', min: 65, max: 100 } },
        { categoricalIn: { key: 'lighting', values: ['soft'] } },
      ] })).toEqual(items)
    } finally {
      browseEntityStore.evict(path)
      browseEntityStore.evict(other.path)
    }
  })

  it('keeps live edits on unseen hits and pending clears without reviving older annotations', () => {
    const client = new QueryClient()
    const hit: EmbeddingSearchItem = {
      row_index: 0, score: 1, path: '/new.jpg', name: 'new.jpg', mime: 'image/jpeg',
      width: 6, height: 8, size: 42, has_thumbnail: true, has_metadata: true, star: 5,
    }
    const saved: Sidecar = {
      v: 1, version: 2, notes: 'Peer edit', tags: ['new'], star: 2, updated_at: '', updated_by: 'peer',
    }
    try {
      const key = annotations.sidecarQueryKey(hit.path)
      client.setQueryData(key, saved, { updatedAt: 10 })
      storeSimilarityResults([hit], browseEntityStore.beginRequest('complete'), client, 9)
      expect(browseEntityStore.get(hit.path)).toMatchObject({ notes: 'Peer edit', tags: ['new'], star: 2 })
      browseEntityStore.setPendingRating(hit.path, null)
      storeSimilarityResults([{ ...hit, notes: 'Newer' }], browseEntityStore.beginRequest('complete'), client, 11)
      expect(browseEntityStore.get(hit.path)).toMatchObject({ notes: 'Newer', star: null })
      expect(hit.star).toBe(5)
      browseEntityStore.setPendingRating(hit.path, undefined)
      expect(browseEntityStore.get(hit.path)).toMatchObject({ notes: 'Newer', star: 5 })
    } finally {
      browseEntityStore.setPendingRating(hit.path, undefined)
      client.clear()
      browseEntityStore.evict(hit.path)
    }
  })

  it('normalizes scope and changes identity across session resets', () => {
    expect(similarityOwnerKey('/scope-a/', 2)).toBe(similarityOwnerKey('/scope-a', 2))
    expect(similarityOwnerKey('/scope-a', 3)).not.toBe(similarityOwnerKey('/scope-a', 2))
  })

  it('accepts only the latest request from the active owner', () => {
    const owner = similarityOwnerKey('/scope-a', 2)

    expect(isCurrentSimilarityRequest(owner, 4, owner, 4)).toBe(true)
    expect(isCurrentSimilarityRequest(owner, 3, owner, 4)).toBe(false)
    expect(isCurrentSimilarityRequest(
      owner,
      4,
      similarityOwnerKey('/scope-b', 2),
      4,
    )).toBe(false)
  })
})
