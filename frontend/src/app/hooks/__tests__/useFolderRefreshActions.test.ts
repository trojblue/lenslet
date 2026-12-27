import { describe, expect, it } from 'vitest'
import { browseQueryKey, folderFacetsQueryKey, folderQueryKey } from '../../../api/folders'
import { shouldRefreshFolderQuery } from '../useFolderRefreshActions'

describe('refreshing a folder in the tree', () => {
  it('updates direct children and recursive ancestors without touching siblings', () => {
    const refreshes = (key: readonly unknown[]) => shouldRefreshFolderQuery(key, '/photos/coast')
    expect(refreshes(folderQueryKey('/photos/coast'))).toBe(true)
    expect(refreshes(folderQueryKey('/photos/coast/tide'))).toBe(true)
    expect(refreshes(folderQueryKey('/photos/coast/tide', { countOnly: true }))).toBe(true)
    expect(refreshes(folderQueryKey('/photos/coastline', { countOnly: true }))).toBe(false)
    expect(refreshes(folderQueryKey('/photos'))).toBe(false)
    expect(refreshes(folderQueryKey('/photos', { countOnly: true }))).toBe(true)
    expect(refreshes(folderQueryKey('/', { countOnly: true }))).toBe(false)
    expect(refreshes(folderQueryKey('/photos', { recursive: true }))).toBe(true)
    expect(refreshes(['folder-count', '/'])).toBe(true)
    expect(refreshes(['folder-count', '/photos'])).toBe(true)
    expect(refreshes(['folder-count', '/photos/coast/tide'])).toBe(true)
    expect(refreshes(['folder-count', '/photos/coastline'])).toBe(false)
  })

  it('leaves the gallery, facets and selection to their shared generation change', () => {
    const options = {
      path: '/photos',
      filters: { and: [] },
      sort: { kind: 'builtin', key: 'added', dir: 'desc' } as const,
      generationToken: '5',
    }
    expect(shouldRefreshFolderQuery(browseQueryKey(options), '/')).toBe(false)
    expect(shouldRefreshFolderQuery(folderFacetsQueryKey(options), '/')).toBe(false)
    expect(shouldRefreshFolderQuery(['selection-window', { identity: '5' }], '/')).toBe(false)
  })
})
