import { useEffect } from 'react'
import { useQueries, useQueryClient } from '@tanstack/react-query'
import { folderCountQueryKey, folderCountQueryOptions, folderQueryKey, folderQueryOptions } from '../../../api/folders'
import { usePollingEnabled } from '../../../api/polling'
import { joinPath } from '../../../lib/paths'
import type { BrowseFolderPayload } from '../../../lib/types'

// Direct counts include child folder names. Leave image rows and their
// potentially wide metric columns to the paged gallery.
const TREE_LISTING = { countOnly: true } as const

export type TreeRoot = { path: string; label: string }
export type TreeFolder = TreeRoot & {
  kind: 'folder'
  depth: number
  position: number
  siblings: readonly { name: string }[]
  expanded?: boolean
  count?: number
}
export type TreeStatus = {
  kind: 'status'
  path: string
  depth: number
  failed: boolean
  retry: () => void
}
export type TreeRow = TreeFolder | TreeStatus

type Branch = {
  expanded: boolean
  data?: BrowseFolderPayload
  count?: number
  failed: boolean
  retry: () => void
}

export function folderAncestors(path: string): string[] {
  const ancestors = ['/']
  let current = ''
  for (const part of path.split('/').filter(Boolean)) {
    current += '/' + part
    ancestors.push(current)
  }
  return ancestors
}

export function shouldObserveFolderNode(
  active: boolean,
  path: string,
  expanded: boolean,
  current: boolean,
): boolean {
  return active && (path === '/' || expanded || current)
}

function buildFolderRows(roots: TreeRoot[], branches: Map<string, Branch>): TreeRow[] {
  const rows: TreeRow[] = []
  function add(path: string, label: string, depth: number, position: number, siblings: TreeFolder['siblings'], knownLeaf = false) {
    const branch = branches.get(path)
    const data = branch?.data
    // Expanded rows can discover new children before the parent refreshes.
    // A collapsed row's cached children may already have been removed.
    const showingChildren = branch?.expanded && !!data?.folders.length
    const leaf = !showingChildren && (knownLeaf || data?.folders.length === 0)
    rows.push({
      kind: 'folder', path, label, depth, position, siblings,
      expanded: leaf ? undefined : branch?.expanded ?? false,
      count: branch?.count,
    })
    if (leaf || !branch?.expanded) return
    if (!data) {
      rows.push({ kind: 'status', path, depth, failed: branch.failed, retry: branch.retry })
      return
    }
    data.folders.forEach(({ name, kind }, index) => {
      add(joinPath(path, name), name, depth + 1, index + 1, data.folders, kind === 'leaf')
    })
  }
  const rootNames = roots.map(({ label }) => ({ name: label }))
  roots.forEach(({ path, label }, i) => add(path, label, 0, i + 1, rootNames))
  return rows
}

// Ancestors enter the expansion map before their descendants. Subscribe to
// a child only after its parent lists it, including for paths from URLs.
export function visibleBranches(
  roots: TreeRoot[],
  expanded: Map<string, boolean>,
  lookup: (path: string) => BrowseFolderPayload | undefined,
): string[] {
  const visible = new Set(roots.map(root => root.path))
  const children = new Map<string, Set<string>>()
  for (const path of expanded.keys()) {
    if (visible.has(path)) continue
    const split = path.lastIndexOf('/')
    const parent = path.slice(0, split) || '/'
    if (!visible.has(parent) || !expanded.get(parent)) continue
    if (!children.has(parent)) {
      children.set(parent, new Set(lookup(parent)?.folders.map(folder => folder.name)))
    }
    if (children.get(parent)?.has(path.slice(split + 1))) visible.add(path)
  }
  return [...visible]
}

// Track visited branches in the open tree independently of the scroll window.
export function useFolderTreeRows(
  active: boolean,
  roots: TreeRoot[],
  current: string,
  expanded: Map<string, boolean>,
  initial?: BrowseFolderPayload,
) {
  const polling = usePollingEnabled()
  const client = useQueryClient()
  const scopeTotal = initial?.path === current ? initial.total_items ?? undefined : undefined
  // Render the current gallery's recursive total directly. Keep it in the
  // branch cache too so the next navigation can reuse it without a request.
  useEffect(() => {
    if (scopeTotal !== undefined) client.setQueryData(folderCountQueryKey(current), scopeTotal)
  }, [client, current, scopeTotal])
  // The presented page already lists its direct children at every depth.
  // Waiting for a second read would insert a temporary row below a leaf.
  const paths = visibleBranches(roots, expanded, path => (
    path === initial?.path ? initial : client.getQueryData<BrowseFolderPayload>(folderQueryKey(path, TREE_LISTING))
  ))
  const enabled = paths.map(path => shouldObserveFolderNode(active, path, !!expanded.get(path), current === path))
  const folders = useQueries({
    queries: paths.map((path, i) => {
      // Ancestors reveal the active row on a deep link. Other tree reads
      // yield the two folder slots to the gallery and its field schema.
      const ancestor = path !== current && (path === '/' || current.startsWith(path + '/'))
      return folderQueryOptions(path, polling, {
        ...TREE_LISTING, enabled: enabled[i], priority: ancestor ? 'demand' : 'visible',
      })
    }),
  })
  const payloads = paths.map((path, i) => path === initial?.path ? initial : folders[i].data)
  // Collapsed branches still display their totals. Refresh those counts
  // without fetching hidden children or revisiting the current gallery.
  const totals = useQueries({
    queries: paths.map((path, i) => folderCountQueryOptions(path, polling, {
      enabled: active && path !== current && !!payloads[i]?.folders.length,
    })),
  })
  const branches = new Map<string, Branch>()
  paths.forEach((path, i) => {
    const data = payloads[i]
    const leaf = data?.folders.length === 0
    const count = leaf ? data.total_items ?? undefined : totals[i].data
    const unavailable = leaf ? folders[i].isError : totals[i].isError
    const currentTotal = path === current ? scopeTotal : undefined
    branches.set(path, {
      expanded: !!expanded.get(path), data, count: currentTotal ?? (unavailable ? undefined : count),
      failed: folders[i].isError, retry: folders[i].refetch,
    })
  })
  return buildFolderRows(roots, branches)
}
