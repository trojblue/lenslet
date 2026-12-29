import { describe, expect, it } from 'vitest'
import {
  mergeSelectionWindow,
  reconcileSettledSelection,
  resolveRetainedCompareItems,
  resolveCompareOrderedItems,
  resolveAdjacentImagePath,
  resolveSelectionOrderedItems,
  resolveScopeBoundaryViewerPath,
  resolveViewerGridRestorePath,
  resolveViewerRange,
  extendViewerOrder,
  viewerOrderEdits,
} from '../useAppSelectionViewerCompare'
import type { BrowseItemPayload } from '../../../lib/types'
import { indexBrowseItems } from '../../model/browseEntityStore'

function buildItem(path: string, name: string): BrowseItemPayload {
  return {
    path,
    name,
    mime: 'image/png',
    width: 100,
    height: 100,
    size: 1,
    has_thumbnail: true,
    has_metadata: false,
  }
}

describe('useAppSelectionViewerCompare guards', () => {
  it('adds adjacent pages to a viewer without changing peer or edited-view navigation', () => {
    const paths = ['/3.jpg', '/4.jpg']
    const current = { paths, revision: 1 }
    const loaded = ['/2.jpg', ...paths, '/5.jpg']
    expect(extendViewerOrder({ paths: [] }, paths, 1)).toBe(paths)
    expect(extendViewerOrder(current, loaded, 1)).toBe(loaded)
    expect(extendViewerOrder(current, loaded, 2)).toBeNull()
    expect(extendViewerOrder({ ...current, selection: [] }, loaded, 1)).toBeNull()
    expect(extendViewerOrder(current, ['/2.jpg', '/4.jpg', '/3.jpg'], 1)).toBeNull()
    expect(extendViewerOrder(current, ['/3.jpg', '/5.jpg', '/4.jpg'], 1)).toBeNull()
    expect(extendViewerOrder(current, ['/3.jpg', '/5.jpg'], 1)).toBeNull()
    const refreshed = [...paths]
    expect(extendViewerOrder(current, refreshed, 1)).toBe(refreshed)
  })

  it('keeps locally rated photos in place while paging through the remaining matches', () => {
    const paths = ['b', 'c', 'd', 'e']
    const visit = { paths, revision: 1, excludedByRating: new Set(['b', 'd']) }
    expect(extendViewerOrder(visit, ['c', 'e'], 1)).toBe(paths)
    expect(extendViewerOrder(visit, ['a', 'c', 'e', 'f'], 1)).toEqual(['a', ...paths, 'f'])
    expect(extendViewerOrder(visit, ['a', 'b', 'c', 'e', 'f'], 1)).toEqual(['a', ...paths, 'f'])
    expect(extendViewerOrder(visit, ['c', 'd', 'e', 'b'], 1)).toBeNull()
    expect(extendViewerOrder(visit, ['c', 'f', 'e'], 1)).toBeNull()
    expect(extendViewerOrder(visit, ['c', 'f'], 1)).toBeNull()
    expect(extendViewerOrder(visit, ['c', 'e', 'f'], 2)).toBeNull()
    expect(extendViewerOrder({ ...visit, paths: ['b', 'd'] }, ['f'], 1)).toBeNull()
  })

  it('preserves absolute positions through real prepends and freezes when an unseen page changes', () => {
    const paths = ['c', 'd', 'e']
    const visit = { paths, revision: 1, range: { offset: 2, total: 8 } }
    const grown = ['b', ...paths, 'f']
    expect(extendViewerOrder(visit, grown, 1, { offset: 1, total: 8 })).toBe(grown)
    const pinned = { ...visit, range: { ...visit.range, generation: 'original' } }
    const moved = { offset: 2, total: 8, generation: 'reordered' }
    // An edit on a previous page can preserve this entire window.
    expect(extendViewerOrder(pinned, paths, 1, moved)).toBeNull()
    expect(extendViewerOrder(pinned, grown, 1, { ...moved, offset: 1 })).toBeNull()
    expect(extendViewerOrder(pinned, paths, 1, pinned.range)).toBe(paths)
    expect(extendViewerOrder(visit, paths, 1, { offset: 2, total: 7 })).toBeNull()
    expect(extendViewerOrder(visit, [...paths], 1, { offset: 1, total: 7 })).toBeNull()
    expect(extendViewerOrder(visit, grown, 1, { offset: 0, total: 8 })).toBeNull()
    const rated = { ...visit, excludedByRating: new Set(['d']) }
    const page = ['b', 'c', 'e', 'f']
    expect(extendViewerOrder(rated, page, 1, { offset: 1, total: 7 })).toEqual(grown)
    expect(extendViewerOrder(rated, page, 1, { offset: 1, total: 6 })).toBeNull()
    expect(extendViewerOrder(visit, ['d', 'e'], 1, { offset: 3, total: 8 })).toBe(paths)
  })

  it('can page again after undo pushes a visited neighbor out of the loaded window', () => {
    const paths = ['a', 'b', 'c', 'd']
    const restored = { paths, revision: 1 }
    expect(extendViewerOrder(restored, ['a', 'b', 'c'], 1)).toBe(paths)
    expect(extendViewerOrder(restored, ['b', 'c', 'd'], 1)).toBe(paths)
    expect(extendViewerOrder(restored, ['a', 'c', 'd'], 1)).toBeNull()
    expect(extendViewerOrder(restored, ['a', 'b', 'c', 'e'], 1)).toBeNull()
    expect(extendViewerOrder(restored, [...paths, 'e'], 1)).toEqual([...paths, 'e'])
  })

  it('accepts each local removal once, even if the gallery projects it before the new order arrives', () => {
    const paths = ['a', 'b', 'c']
    const range = { offset: 0, total: 8, generation: 'original' }
    const visit = { paths, revision: 1, range, excludedByRating: new Set(['b']) }
    const projection = { ...range, total: 7 }
    const projected = extendViewerOrder(visit, ['a', 'c'], 1, projection)
    expect(projected).toBe(paths)
    expect(resolveViewerRange(visit, projected, projection)).toBe(range)

    const refreshed = { ...projection, generation: 'rated' }
    expect(viewerOrderEdits(visit)).toEqual([{ index: 1, path: 'b', insert: true }])
    const next = extendViewerOrder(visit, ['a', 'c', 'd'], 1, refreshed)!
    expect(next).toEqual([...paths, 'd'])
    const rated = { ...visit, paths: next, range: resolveViewerRange(visit, next, refreshed) }
    const peer = { ...refreshed, generation: 'peer' }
    expect(extendViewerOrder(rated, ['a', 'c', 'd'], 1, peer)).toBeNull()
    expect(extendViewerOrder(rated, ['a', 'c', 'd', 'f'], 1, peer)).toBeNull()
    expect(extendViewerOrder(rated, ['a', 'c', 'd', 'e'], 1, refreshed)).toEqual([...next, 'e'])

    const twice = { ...rated, excludedByRating: new Set(['b', 'c']) }
    const again = { ...refreshed, total: 6, generation: 'twice' }
    const same = extendViewerOrder(twice, ['a', 'd'], 1, again)
    expect(same).toBe(next)
    const confirmed = { ...twice, range: resolveViewerRange(twice, same, again) }
    expect(extendViewerOrder(confirmed, ['a', 'd'], 1, { ...again, generation: 'peer' })).toBeNull()
    const undo = { ...confirmed, excludedByRating: new Set<string>() }
    expect(viewerOrderEdits(undo)).toEqual([
      { index: 1, path: 'b', insert: false },
      { index: 2, path: 'c', insert: false },
    ])
    const restored = extendViewerOrder(undo, ['a', 'b', 'c'], 1, range)
    expect(restored).toBe(next)
    const original = { ...undo, range: resolveViewerRange(undo, restored, range) }
    expect(extendViewerOrder(original, [...next, 'e'], 1, range)).toEqual([...next, 'e'])
    expect(extendViewerOrder(original, next, 1, { ...range, generation: 'peer' })).toBeNull()
  })

  it('distinguishes a simultaneous undo and removal from a peer reorder with the same total', () => {
    const paths = ['a', 'b', 'c']
    const range = { offset: 0, total: 9, generation: 'rated', confirmedExclusions: new Set(['b']) }
    const visit = { paths, revision: 1, range, excludedByRating: new Set(['b']) }
    const page = { offset: 0, total: 8, generation: 'updated' }
    expect(extendViewerOrder(visit, ['a', 'c'], 1, page)).toBeNull()
    const swapped = { ...visit, excludedByRating: new Set(['c']) }
    expect(viewerOrderEdits({ ...swapped, range: { ...range, offset: 4 } })).toEqual([
      { index: 5, path: 'b', insert: false },
      { index: 6, path: 'c', insert: true },
    ])
    expect(extendViewerOrder(swapped, ['a', 'b'], 1, page)).toBe(paths)
    expect(extendViewerOrder(swapped, ['a', 'b'], 2, page)).toBeNull()
    expect(extendViewerOrder(swapped, ['a', 'c'], 1, page)).toBeNull()
  })

  it('resolves compare/selection items in selected path order', () => {
    const selectedPaths = ['/images/b.png', '/images/a.png', '/images/missing.png']
    const selectionPool = [
      buildItem('/images/a.png', 'a-from-pool'),
      buildItem('/images/b.png', 'b-from-pool'),
    ]
    const items = [
      buildItem('/images/a.png', 'a-from-items'),
      buildItem('/images/b.png', 'b-from-items'),
    ]

    const ordered = resolveSelectionOrderedItems(selectedPaths, indexBrowseItems(items, selectionPool))
    expect(ordered.map((item) => item.path)).toEqual(['/images/b.png', '/images/a.png'])
    expect(ordered.map((item) => item.name)).toEqual(['b-from-pool', 'a-from-pool'])
  })

  it('resolves gallery-ordered compare items from current sorted item list', () => {
    const selectedPaths = ['/images/b.png', '/images/a.png']
    const items = [
      buildItem('/images/a.png', 'a-from-items'),
      buildItem('/images/b.png', 'b-from-items'),
      buildItem('/images/c.png', 'c-from-items'),
    ]

    const selection = resolveSelectionOrderedItems(selectedPaths, indexBrowseItems(items))
    const ordered = resolveCompareOrderedItems(selection, items, 'gallery')
    expect(ordered.map((item) => item.path)).toEqual(['/images/a.png', '/images/b.png'])
    expect(ordered.map((item) => item.name)).toEqual(['a-from-items', 'b-from-items'])
  })

  it('switches compare ordering strategy based on compare order mode', () => {
    const selectedPaths = ['/images/b.png', '/images/a.png']
    const selectionPool = [
      buildItem('/images/a.png', 'a-from-pool'),
      buildItem('/images/b.png', 'b-from-pool'),
    ]
    const items = [
      buildItem('/images/a.png', 'a-from-items'),
      buildItem('/images/b.png', 'b-from-items'),
    ]

    const selection = resolveSelectionOrderedItems(selectedPaths, indexBrowseItems(items, selectionPool))
    const galleryOrdered = resolveCompareOrderedItems(selection, items, 'gallery')
    expect(galleryOrdered.map((item) => item.path)).toEqual(['/images/a.png', '/images/b.png'])

    const selectionOrdered = resolveCompareOrderedItems(selection, items, 'selection')
    expect(selectionOrdered).toBe(selection)
    expect(selectionOrdered.map((item) => item.path)).toEqual(['/images/b.png', '/images/a.png'])
  })

  it('keeps earlier and later selected photos in gallery order around an anchored page', () => {
    const [first, second, third, fourth] = ['a', 'b', 'c', 'd'].map(path => buildItem(path, path))
    const loaded = [second, third]
    const sparse = [first, fourth]
    const positions = new Map([['a', 0], ['d', 1804]])
    const selection = [third, fourth, first]
    const order = mergeSelectionWindow(loaded, 538, sparse, positions)
    expect(resolveCompareOrderedItems(selection, order, 'gallery')).toEqual([first, third, fourth])
    expect(resolveCompareOrderedItems(selection, order, 'selection')).toBe(selection)
    expect(mergeSelectionWindow(loaded, 538, [first], positions)).toEqual([first, second, third])
    expect(mergeSelectionWindow(loaded, 0, [fourth], positions)).toEqual([second, third, fourth])
    expect(mergeSelectionWindow(loaded, 0, [], new Map())).toBe(loaded)
  })

  it('resolves fullscreen next and previous from the supplied sorted path order', () => {
    const metricSortedPaths = ['/images/high.png', '/images/mid.png', '/images/low.png']

    expect(resolveAdjacentImagePath(metricSortedPaths, 1, 1)).toBe('/images/low.png')
    expect(resolveAdjacentImagePath(metricSortedPaths, 1, -1)).toBe('/images/high.png')
    expect(resolveAdjacentImagePath(metricSortedPaths, 2, 1)).toBeNull()
    expect(resolveAdjacentImagePath(metricSortedPaths, -1, 1)).toBeNull()
  })

  it('restores the grid to the navigated fullscreen image before the originally focused image', () => {
    expect(resolveViewerGridRestorePath(
      ['/images/next.png'],
      '/images/next.png',
      '/images/original.png',
    )).toBe('/images/next.png')
    expect(resolveViewerGridRestorePath(['/old.png'], '/requested.png', '/old.png')).toBe('/requested.png')
    expect(resolveViewerGridRestorePath([], '/images/current.png', '/images/original.png')).toBe('/images/current.png')
    expect(resolveViewerGridRestorePath([], null, '/images/original.png')).toBe('/images/original.png')
  })

  it('reconciles selection only against complete settled membership', () => {
    const selectedPaths = ['/images/a.png', '/images/b.png']

    expect(reconcileSettledSelection(selectedPaths, path => path === '/images/a.png', false)).toBe(selectedPaths)
    expect(reconcileSettledSelection(selectedPaths, path => path === '/images/a.png', true)).toEqual([
      '/images/a.png',
    ])
    expect(reconcileSettledSelection(selectedPaths, () => false, true)).toEqual([])
  })

  it('projects retained entities only for paths that remain explicitly selected', () => {
    const retained = [
      buildItem('/images/a.png', 'a'),
      buildItem('/images/b.png', 'b'),
    ]

    const byPath = indexBrowseItems(retained)
    expect(resolveSelectionOrderedItems(['/images/b.png'], byPath).map((item) => item.path))
      .toEqual(['/images/b.png'])
    expect(resolveSelectionOrderedItems([], byPath)).toEqual([])
  })

  it('drops retained Compare items immediately when selection is explicitly cleared', () => {
    const retained = [
      buildItem('/images/a.png', 'a'),
      buildItem('/images/b.png', 'b'),
    ]

    expect(resolveRetainedCompareItems([], retained, retained)).toEqual([])
    expect(resolveRetainedCompareItems(['/images/b.png'], retained, retained).map((item) => item.path))
      .toEqual(['/images/b.png'])
  })

  it('keeps only explicit viewer hash targets across folder scope changes', () => {
    expect(resolveScopeBoundaryViewerPath('/images/a.png')).toBe('/images/a.png')
    expect(resolveScopeBoundaryViewerPath(null)).toBeNull()
    expect(resolveScopeBoundaryViewerPath(undefined)).toBeNull()
  })
})
