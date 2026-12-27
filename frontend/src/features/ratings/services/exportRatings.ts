import { getImageLabel } from '../../../lib/paths'
import type { BrowseItemPayload } from '../../../lib/types'

export type ExportFormat = 'csv' | 'json'

const columns = ['path', 'folder', 'name', 'star', 'type', 'size', 'width', 'height', 'tags', 'notes'] as const

// Browse rows can have zero dimensions until the current image column is measured.
function knownDimension(value: number): number | null {
  return Number.isFinite(value) && value > 0 ? value : null
}

// Only include gallery metadata. Source URLs and private table columns stay out of both formats.
function ratingRecord(item: BrowseItemPayload) {
  const slash = item.path.lastIndexOf('/')
  return {
    path: item.path,
    folder: slash > 0 ? item.path.slice(0, slash) : '/',
    name: getImageLabel(item.path),
    star: item.star ?? null,
    type: item.mime,
    size: item.size,
    width: knownDimension(item.width),
    height: knownDimension(item.height),
    tags: item.tags ?? [],
    notes: item.notes ?? '',
  }
}

function csvRow(record: ReturnType<typeof ratingRecord>): string {
  return columns.map((key) => {
    const value = record[key]
    const text = Array.isArray(value) ? value.join(', ') : String(value ?? '')
    return '"' + text.replaceAll('"', '""') + '"'
  }).join(',')
}

// Convert each page to bytes before fetching another. Keep only the output, never the full browse payload.
export function createRatingsExport(format: ExportFormat) {
  const csv = format === 'csv'
  const chunks: Blob[] = []
  return {
    append(items: readonly BrowseItemPayload[]) {
      if (!items.length) return
      const rows = items.map((item) => {
        const record = ratingRecord(item)
        return csv ? csvRow(record) : '  ' + JSON.stringify(record, null, 2).replaceAll('\n', '\n  ')
      })
      const separator = csv ? '\n' : ',\n'
      chunks.push(new Blob([chunks.length ? separator : '\n', rows.join(separator)]))
    },
    blob(): Blob {
      return csv
        ? new Blob([columns.join(','), ...chunks], { type: 'text/csv;charset=utf-8' })
        : new Blob(['[', ...chunks, '\n]'], { type: 'application/json;charset=utf-8' })
    },
  }
}
