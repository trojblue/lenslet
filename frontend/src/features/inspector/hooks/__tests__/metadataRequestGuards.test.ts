import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../../../api/client'
import { FetchError } from '../../../../lib/fetcher'
import type { ImageMetadataResponse } from '../../../../lib/types'
import {
  MAX_INSPECTOR_COMPARE_PATHS,
  metadataErrorMessage,
  metadataQuery,
  readMetadataResponse,
  resolveCompareMetadataTargets,
} from '../metadataRequestGuards'
import { selectCompareSnapshot } from '../useInspectorCompareMetadata'

const response = (path: string, value: string): ImageMetadataResponse => ({
  path, format: 'png', meta: { value },
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('inspector metadata request guards', () => {
  it('limits comparisons to the first six paths while preserving significant whitespace', () => {
    const paths = [
      '/a.png', '/images/  leading-space.png', '/b.png', '/c.png', '/images/trailing-space  .png',
      '/d.png', '/e.png',
    ]
    expect(resolveCompareMetadataTargets(false, paths)).toEqual({ paths: [], truncatedCount: 0 })
    const targets = resolveCompareMetadataTargets(true, ['', ...paths, ''])
    expect(targets.paths).toEqual(paths.slice(0, MAX_INSPECTOR_COMPARE_PATHS))
    expect(targets.truncatedCount).toBe(1)
  })

  it('rejects incorrect identities and malformed successful responses, while allowing empty metadata', () => {
    const payload = response('/a.png', 'a')
    expect(readMetadataResponse('/a.png', payload)).toBe(payload.meta)
    expect(readMetadataResponse('/a.png', { ...payload, meta: {} })).toEqual({})
    const invalid = [
      null, '<html>', { ...payload, path: '/b.png' }, { path: '/a.png', format: 'png' },
      { ...payload, meta: null }, { ...payload, meta: [] }, { ...payload, meta: 'broken' },
    ]
    for (const item of invalid) {
      expect(() => readMetadataResponse('/a.png', item as ImageMetadataResponse)).toThrow('Could not read metadata')
    }
  })

  it('reports unreadable file info without discarding independently extracted PNG text', () => {
    const payload = { ...response('/a.png', 'a'), meta: { pil_info: { _error: 'file cannot be decoded' } } }
    expect(() => readMetadataResponse('/a.png', payload)).toThrow('Could not read file info')
    const partial = { ...payload.meta, found_text_chunks: [{ text: 'available' }] }
    expect(readMetadataResponse('/a.png', { ...payload, meta: partial })).toEqual(partial)
    expect(metadataErrorMessage(new FetchError(502, '<html>', '/metadata', '<html>'))).toBe('Could not load metadata.')
    expect(metadataErrorMessage(new FetchError(422, 'failed to decode source image', '/metadata', {})))
      .toBe('This file may be damaged or unsupported.')
    expect(metadataErrorMessage(new FetchError(413, 'too large', '/metadata', {})))
      .toBe('This image exceeds the download size limit.')
  })

  it('bounds metadata nesting before rendering or comparing an invalid response', () => {
    let nested: unknown = 0
    for (let i = 0; i < 4500; i++) nested = [nested]
    expect(() => readMetadataResponse('/a.png', { ...response('/a.png', 'a'), meta: { nested } }))
      .toThrow('nested too deeply')
  })

  it('shares one read across active observers and aborts superseded requests in the correct scope', async () => {
    const completions: ((value: ImageMetadataResponse) => void)[] = []
    const fetch = vi.spyOn(api, 'getMetadata').mockImplementation(() =>
      new Promise((resolve) => completions.push(resolve)))
    const client = new QueryClient()
    const single = new QueryObserver(client, metadataQuery('first', '/a.png', true))
    const comparison = new QueryObserver(client, metadataQuery('first', '/a.png', true))
    const stopSingle = single.subscribe(() => {})
    const stopComparison = comparison.subscribe(() => {})
    try {
      expect(fetch).toHaveBeenCalledTimes(1)
      single.setOptions(metadataQuery('first', '/b.png', true))
      expect(fetch.mock.calls[0][1]?.aborted).toBe(false)
      comparison.setOptions(metadataQuery('first', '/b.png', true))
      expect(fetch.mock.calls[0][1]?.aborted).toBe(true)
      expect(fetch).toHaveBeenCalledTimes(2)
      single.setOptions(metadataQuery('second', '/b.png', true))
      expect(fetch).toHaveBeenCalledTimes(3)
      const latest = single.refetch({ cancelRefetch: false })
      expect(fetch).toHaveBeenCalledTimes(3)
      completions[2](response('/b.png', 'current'))
      completions[1](response('/b.png', 'old workspace'))
      completions[0](response('/a.png', 'stale path'))
      await latest
      expect(single.getCurrentResult().data).toEqual({ value: 'current' })
      expect(comparison.getCurrentResult().data).toEqual({ value: 'old workspace' })
      single.setOptions(metadataQuery('second', '/b.png', false))
      single.setOptions(metadataQuery('second', '/b.png', true))
      expect(fetch).toHaveBeenCalledTimes(3)
    } finally {
      stopComparison()
      stopSingle()
      client.clear()
    }
  })

  it('binds order, limits and values to one complete comparison across pending changes and errors', () => {
    const a = { data: { value: 1 }, error: null }
    const b = { data: { value: 2 }, error: null }
    const c = { data: { value: 3 }, error: null }
    const first = resolveCompareMetadataTargets(true, ['/a.png', '/b.png'])
    const next = resolveCompareMetadataTargets(true, ['/c.png', '/a.png'])
    const stored = selectCompareSnapshot(null, 'one', first, [a, b], false)
    expect(selectCompareSnapshot(stored, 'one', next, [c, a], true)).toBe(stored)
    expect(selectCompareSnapshot(stored, 'one', first, [a, b], false)).toBe(stored)
    expect(selectCompareSnapshot(stored, 'two', next, [c, a], true)).toBeNull()
    expect(selectCompareSnapshot(stored, 'one', { paths: [], truncatedCount: 0 }, [], false)).toBeNull()
    const ready = selectCompareSnapshot(stored, 'one', next, [c, a], false)
    expect(ready?.targets.paths).toEqual(['/c.png', '/a.png'])
    expect(ready?.records).toEqual({ '/c.png': c.data, '/a.png': a.data })
    const failed = selectCompareSnapshot(ready, 'one', next, [c, { error: new Error('offline') }], false)
    expect(failed?.error).toContain('a.png')
    expect(failed?.error).toContain('offline')
    expect(failed?.records).toEqual({})
  })
})
