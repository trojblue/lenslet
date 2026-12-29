import type { QueryClient } from '@tanstack/react-query'
import { api } from '../../api/client'
import { buildBrowseQueryRequest, type BrowseQueryOptions } from '../../api/folders'
import { itemDetailQueryKey } from '../../api/items'
import { thumbnailObjectUrlCache } from '../../features/browse/model/thumbnailObjectUrlCache'
import { isDerivedMetricKey } from '../../lib/metrics'
import { metricSortKeys } from '../../lib/sort'
import { createRatingsExport, type ExportFormat } from '../../features/ratings/services/exportRatings'
import { BACKEND_BROWSE_PAGE_SIZE } from '../../lib/constants'
import { downloadBlob } from '../../lib/download'
import { isImageColumnError } from '../../lib/fetcher'
import { folderContains, getImageLabel } from '../../lib/paths'
import type { BrowseItemPayload, ContextMenuState } from '../../lib/types'
import { currentImageColumnId } from '../routing/workspaceHistory'

export function metadataScope(ctx: ContextMenuState): (path: string) => boolean {
  if (ctx.kind !== 'tree') {
    const paths = new Set(ctx.payload.paths)
    return (path) => paths.has(path)
  }
  return folderContains(ctx.payload.path)
}

// Selection data includes live annotations and off-page rows. The numbers in the grid
// may follow a different order. Never export a partial or superseded selection.
export function resolveMenuSelection(
  paths: readonly string[],
  items: readonly BrowseItemPayload[],
  order: readonly string[],
): BrowseItemPayload[] | null {
  if (!paths.length || paths.length !== items.length || paths.length !== order.length) return null
  if (items.some((item, index) => item.path !== paths[index])) return null
  const byPath = new Map(items.map((item) => [item.path, item]))
  const ordered = []
  for (const path of order) {
    const item = byPath.get(path)
    if (!item) return null
    ordered.push(item)
    byPath.delete(path)
  }
  return ordered
}

function saveMetadata(blob: Blob, scope: string, format: ExportFormat): void {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  downloadBlob(blob, `metadata_${scope}_${stamp}.${format}`)
}

export async function downloadOriginals(items: readonly Pick<BrowseItemPayload, 'path'>[], signal: AbortSignal) {
  if (!items.length || signal.aborted) return
  const column = currentImageColumnId()
  // Browsers can silently drop subsequent downloads from the same click.
  const single = items.length === 1
  try {
    const blob = single
      ? await api.getFile(items[0].path, signal)
      : await api.getOriginalsArchive(items.map(item => item.path), signal)
    if (signal.aborted) return
    if (column !== currentImageColumnId()) return { columnChanged: true }
    downloadBlob(blob, single ? getImageLabel(items[0].path) : 'lenslet-originals.zip')
  } catch (failure) {
    return { failure, columnChanged: isImageColumnError(failure) || column !== currentImageColumnId() }
  }
}

type DetailCache = { client: QueryClient; scope: string }

function cachedDimensions(item: BrowseItemPayload, cache?: DetailCache) {
  const measured = thumbnailObjectUrlCache.peekDimensions(item.path)
  if (measured) return measured
  if (!cache?.scope) return
  const detail = cache.client.getQueryData<BrowseItemPayload>(itemDetailQueryKey(item.path, cache.scope))
  if (detail && detail.path === item.path && detail.size === item.size && detail.mime === item.mime
      && (detail.hash ?? null) === (item.hash ?? null)) return detail
}

// A thumbnail can be measured after its browse row arrives. Only reuse dimensions
// from this presentation. The selection still owns annotations and all other fields.
function withCachedDimensions(item: BrowseItemPayload, cache?: DetailCache): BrowseItemPayload {
  const measured = cachedDimensions(item, cache)
  if (!measured || measured.width <= 0 || measured.height <= 0) return item
  const { width, height } = measured
  if (item.width === width && item.height === height) return item
  // Tables can supply the encoded size before the image's EXIF rotation is known.
  const rotated = item.width === height && item.height === width
  const compatible = (item.width <= 0 || item.width === width) && (item.height <= 0 || item.height === height)
  if (!rotated && !compatible) return item
  return { ...item, width, height }
}

export function exportSelectionMetadata(
  items: readonly BrowseItemPayload[], format: ExportFormat, cache?: DetailCache,
): void {
  const output = createRatingsExport(format)
  for (let offset = 0; offset < items.length; offset += BACKEND_BROWSE_PAGE_SIZE) {
    const page = items.slice(offset, offset + BACKEND_BROWSE_PAGE_SIZE)
    output.append(page.map(item => withCachedDimensions(item, cache)))
  }
  saveMetadata(output.blob(), 'selection', format)
}

export type FolderOrder = Pick<BrowseQueryOptions, 'sort' | 'randomSeed' | 'derivedMetric'>

export async function exportFolderMetadata(
  path: string, order: FolderOrder, format: ExportFormat, signal: AbortSignal,
): Promise<void> {
  const output = createRatingsExport(format)
  // A folder export includes every row in that branch. Only its ordering
  // comes from the gallery, never a filter, anchor or selected page.
  const { sort } = order
  const request = buildBrowseQueryRequest({
    path, sort, filters: { and: [] },
    randomSeed: sort.kind === 'builtin' && sort.key === 'random' ? order.randomSeed : null,
    derivedMetric: metricSortKeys(sort).some(isDerivedMetricKey) ? order.derivedMetric : null,
  })
  let offset = 0
  let snapshot: { total: number, generation: string, generatedAt: string } | undefined
  while (!signal.aborted) {
    const page = await api.queryFolder({ ...request, offset }, { signal, analysisChannel: 'folder-export' })
    if (signal.aborted) return
    // Keep the identity of the first page, without retaining its full payload.
    snapshot ??= { total: page.scope_total, generation: page.generation_token, generatedAt: page.generated_at }
    const { total, generation, generatedAt } = snapshot
    if (!generation || page.generation_token !== generation || page.generated_at !== generatedAt
        || page.scope_total !== total || page.filtered_total !== total
        || page.path !== request.path || page.offset !== offset
        || page.items.length !== Math.min(request.limit, total - offset)) {
      throw new Error('The folder changed. Try again.')
    }
    output.append(page.items)
    offset += page.items.length
    if (offset === total) {
      const scope = path.replace(/^\/+/, '').replace(/\//g, '_') || 'root'
      saveMetadata(output.blob(), scope, format)
      return
    }
  }
}
