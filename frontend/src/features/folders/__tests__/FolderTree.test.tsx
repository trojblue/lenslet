import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { folderQueryKey } from '../../../api/folders'
import type { BrowseFolderPayload } from '../../../lib/types'
import FolderTree from '../FolderTree'
import { shouldObserveFolderNode, visibleBranches } from '../hooks/useFolderTreeRows'

const ROOT_DATA: BrowseFolderPayload = {
  version: 1,
  path: '/',
  generated_at: 'test',
  items: [],
  folders: [{ name: 'shots', kind: 'branch' }],
  metric_keys: [],
  categorical_keys: [],
}

function renderTree(
  data?: BrowseFolderPayload,
  current = '/',
  { client = new QueryClient(), initialRootCount }: { client?: QueryClient; initialRootCount?: number } = {},
): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <FolderTree
        current={current}
        roots={[{ label: 'Root', path: '/' }]}
        data={data}
        initialRootCount={initialRootCount}
        onOpen={() => {}}
      />
    </QueryClientProvider>,
  )
}

describe('FolderTree stable rows', () => {
  it('does not observe expanded folder queries while its surface is hidden', () => {
    expect(shouldObserveFolderNode(false, '/', true, true)).toBe(false)
    expect(shouldObserveFolderNode(false, '/shots', true, false)).toBe(false)
    expect(shouldObserveFolderNode(true, '/shots', true, false)).toBe(true)
  })

  it('queries only reachable branches of a deep link', () => {
    const roots = [{ label: 'Root', path: '/' }]
    const expanded = new Map([['/', true], ['/shots', true], ['/shots/day', true], ['/orphan', true]])
    const lookup = (path: string) => path === '/' ? ROOT_DATA : undefined

    expect(visibleBranches(roots, expanded, () => undefined)).toEqual(['/'])
    expect(visibleBranches(roots, expanded, lookup)).toEqual(['/', '/shots'])
    // A collapsed row keeps its visible count but needs no full folder load.
    expanded.set('/shots', false)
    expect(visibleBranches(roots, expanded, lookup)).toEqual(['/', '/shots'])
    expect(shouldObserveFolderNode(true, '/shots', false, false)).toBe(false)
    expanded.set('/', false)
    expect(visibleBranches(roots, expanded, lookup)).toEqual(['/'])
  })

  it('mounts a bounded window with the current deep link before the first measurement', () => {
    const folders = Array.from({ length: 10_000 }, (_, index) => ({ name: `shots-${index}`, kind: 'branch' as const }))
    const html = renderTree({ ...ROOT_DATA, folders }, '/shots-9999')
    expect(html.match(/role="treeitem"/g)?.length).toBeLessThan(50)
    expect(html.match(/tabindex="0"/g)).toHaveLength(1)
    expect(html).toMatch(/data-path="\/shots-9999"[^>]*aria-posinset="10000" aria-setsize="10000"[^>]*aria-current="location"[^>]*tabindex="0"/)
  })

  it('renders one reserved pending child row and stable columns', () => {
    const html = renderTree()

    expect(html).toContain('folder-tree-scroll')
    expect(html).toContain('tree-row-count')
    expect(html).toContain('tree-row-action-placeholder')
    expect(html).toContain('Loading folders…')
  })

  it('replaces the pending row with terminal children', () => {
    const html = renderTree(ROOT_DATA)

    expect(html).toContain('shots')
    expect(html).not.toContain('Loading folders…')
  })

  it('uses the presented folder’s children before its direct count request settles', () => {
    const client = new QueryClient()
    client.setQueryData(folderQueryKey('/', { countOnly: true }), ROOT_DATA)
    const html = renderTree({ ...ROOT_DATA, path: '/shots', folders: [], total_items: 4 }, '/shots', { client })
    expect(html).toContain('aria-label="shots 4 items"')
    expect(html).toContain('aria-label="No subfolders in shots"')
    expect(html).not.toContain('Loading folders…')
  })

  it('only hides a child disclosure when the parent index knows it is a leaf', () => {
    const html = renderTree({ ...ROOT_DATA, folders: [
      { name: 'day', kind: 'leaf' },
      { name: 'night', kind: 'branch' },
    ] })
    expect(html).toContain('aria-label="No subfolders in day"')
    expect(html).toContain('aria-label="Expand night"')
    expect(html).not.toContain('0 items')
  })

  it('shows children discovered by refreshing a previously known leaf', () => {
    const client = new QueryClient()
    client.setQueryData(folderQueryKey('/', { countOnly: true }), {
      ...ROOT_DATA, folders: [{ name: 'shots', kind: 'leaf' }],
    })
    const html = renderTree({
      ...ROOT_DATA, path: '/shots', folders: [{ name: 'day', kind: 'leaf' }],
    }, '/shots', { client })
    expect(html).toContain('aria-label="Collapse shots"')
    expect(html).toContain('aria-label="No subfolders in day"')
  })

  it('shows recursive branch totals and direct leaf totals from the same query cache', () => {
    const client = new QueryClient()
    client.setQueryData(['folder-count', '/'], 12)
    client.setQueryData(['folder-count', '/shots'], 99)
    client.setQueryData(folderQueryKey('/', { countOnly: true }), { ...ROOT_DATA, total_items: 3 })
    client.setQueryData(folderQueryKey('/shots', { countOnly: true }), {
      ...ROOT_DATA, path: '/shots', folders: [], total_items: 9,
    })
    client.setQueryData(folderQueryKey('/shots'), { ...ROOT_DATA, path: '/shots', folders: [] })

    const html = renderTree(undefined, '/shots', { client })
    expect(html).toContain('aria-label="Root 12 items"')
    expect(html).toContain('aria-label="shots 9 items"')
    expect(html).not.toContain('Loading folders…')
  })

  it('uses the active gallery scope total even when an older count remains cached', () => {
    const client = new QueryClient()
    client.setQueryData(['folder-count', '/'], 12)
    const html = renderTree({ ...ROOT_DATA, total_items: 13 }, '/', { client })
    expect(html).toContain('aria-label="Root 13 items"')
  })

  it('does not treat a missing total in a count-only response as an empty folder', () => {
    const html = renderTree({ ...ROOT_DATA, folders: [], total_items: null })
    expect(html).toContain('aria-label="Root"')
    expect(html).toContain('data-pending="true"')
    expect(html).not.toContain('0 items')
  })

  it('reserves count space from the collection size before the linked folder loads', () => {
    const child = { ...ROOT_DATA, path: '/shots', total_items: 9 }
    const slot = 'data-small-collection="true"'
    expect(renderTree(undefined, '/shots', { initialRootCount: 81 })).toContain(slot)
    expect(renderTree(child, '/shots', { initialRootCount: 81 })).toContain(slot)
    expect(renderTree(child, '/shots', { initialRootCount: 1000 })).not.toContain(slot)
    expect(renderTree(child, '/shots')).not.toContain(slot)
  })

  it('names a folder with its visible compact total and describes the exact count', () => {
    const total = 1_394_472
    const html = renderTree({ ...ROOT_DATA, total_items: total })
    expect(html).toContain('>1.39M</span>')
    expect(html).toContain('aria-label="Root 1.39M"')
    expect(html).toContain(`aria-description="${total.toLocaleString()} items"`)
    expect(html).toContain(`title="${total.toLocaleString()} items"`)
  })

  it.each([
    ['/shots/still-loading', '/shots'],
    ['/unavailable', '/'],
  ])('keeps one visible ancestor tabbable for %s', (target, entry) => {
    const html = renderTree(ROOT_DATA, target)
    expect(html.match(/tabindex="0"/g)).toHaveLength(1)
    expect(html).toMatch(new RegExp(`data-path="${entry}"[^>]+tabindex="0"`))
    expect(html).not.toContain('aria-current="location"')
  })

  it('announces the current leaf and its singular count without a disclosure action', () => {
    const html = renderTree({ ...ROOT_DATA, folders: [], total_items: 1 })
    expect(html).toContain('aria-label="Root 1 item"')
    expect(html).toContain('aria-current="location"')
    expect(html).not.toContain('aria-expanded')
  })
})
