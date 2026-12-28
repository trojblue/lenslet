import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../client'
import { fetchSelectedPaths, resolveSelectionWindow } from '../selectedWindow'
import { browseEntityStore } from '../../app/model/browseEntityStore'
import type { BrowseQueryResponse } from '../../lib/types'

const options = {
  path: '/', filters: { and: [] }, limit: 2,
  sort: { kind: 'builtin', key: 'name', dir: 'desc' },
} as const

afterEach(() => { vi.restoreAllMocks() })

describe('off-page selection', () => {
  it('checks only missing paths and reuses a verified subset until the query changes', () => {
    const selected = ['/a', '/c', '/b']
    const window = resolveSelectionWindow(null, 'q1', selected, ['/a'])
    expect(window?.paths).toEqual(['/c', '/b'])
    expect(resolveSelectionWindow(window, null, null, [])).toBe(window)
    expect(resolveSelectionWindow(window, 'q1', ['/a', '/b', '/d'], ['/a', '/d'])).toBe(window)
    expect(resolveSelectionWindow(window, 'q2', selected, ['/a', '/c'])?.paths).toEqual(['/b'])
    expect(resolveSelectionWindow(window, 'q1', selected, selected)).toBeNull()
    expect(resolveSelectionWindow(window, 'q1', [], [])).toBeNull()
  })

  it('merges ordered batches, dropping filtered photos before publishing one selection', async () => {
    const query = vi.spyOn(api, 'queryFolder').mockImplementation(async (request) => {
      const rows = ['/e', '/c', '/loaded', '/b', '/a']
        .map((path, position) => ({ path, position }))
        .filter(({ path }) => request.window_paths?.includes(path))
      return {
        items: rows.map(({ path }) => ({ path })),
        window_positions: rows.map(({ position }) => position),
      } as BrowseQueryResponse
    })
    const ingest = vi.spyOn(browseEntityStore, 'ingest').mockReturnValue([])
    const matches = await fetchSelectedPaths(
      { ...options, filters: { and: [] } }, ['/a', '/c', '/b', '/d', '/e'], 8, new AbortController().signal,
    )
    expect(matches).toEqual([
      { path: '/e', position: 0 }, { path: '/c', position: 1 },
      { path: '/b', position: 3 }, { path: '/a', position: 4 },
    ])
    expect(query.mock.calls.map(([request]) => request.window_paths)).toEqual([['/a', '/c'], ['/b', '/d'], ['/e']])
    expect(ingest).toHaveBeenCalledTimes(1)
    expect(ingest.mock.calls[0][0].map(({ path }) => path)).toEqual(matches.map(item => item.path))
  })

  it('cancels superseded work before ingesting stale entities', async () => {
    const controller = new AbortController()
    vi.spyOn(api, 'queryFolder').mockImplementation(async () => {
      controller.abort()
      return { items: [], window_positions: [] } as unknown as BrowseQueryResponse
    })
    const ingest = vi.spyOn(browseEntityStore, 'ingest').mockReturnValue([])
    await expect(fetchSelectedPaths(
      { ...options, filters: { and: [] } }, ['/a'], 4, controller.signal,
    )).rejects.toMatchObject({ name: 'AbortError' })
    expect(ingest).not.toHaveBeenCalled()
  })
})
