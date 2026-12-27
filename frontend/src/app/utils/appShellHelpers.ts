import type { SavedView } from '../../lib/types'

export function makeUniqueViewId(name: string, views: SavedView[]): string {
  const base = slugify(name) || 'view'
  const existing = new Set(views.map((view) => view.id))
  if (!existing.has(base)) return base

  let suffix = 2
  while (existing.has(`${base}-${suffix}`)) {
    suffix += 1
  }
  return `${base}-${suffix}`
}

function slugify(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

export function formatStarValues(values: number[]): string {
  const stars = values.filter(value => value > 0).sort((a, b) => a - b)
  if (!stars.length) return 'Unrated'
  const list = new Intl.ListFormat('en', { type: 'disjunction' }).format(stars.map(String))
  const units = stars.length === 1 && stars[0] === 1 ? 'star' : 'stars'
  return `${list} ${units}${values.includes(0) ? ' or unrated' : ''}`
}

export function formatDateRange(from?: string, to?: string): string {
  if (from && to) return `${from} to ${to}`
  if (from) return `from ${from}`
  if (to) return `to ${to}`
  return ''
}

export function formatScopeLabel(path: string): string {
  if (path === '/' || path === '') return 'Root'
  const segments = path.split('/').filter(Boolean)
  if (!segments.length) return 'Root'
  if (segments.length <= 2) return `/${segments.join('/')}`
  const tail = segments.slice(-2).join('/')
  return `.../${tail}`
}

export function resolveExplicitViewerForScope(
  currentScope: string,
  folderTarget: string,
  imageTarget: string | null,
): string | null {
  if (!imageTarget) return null
  return folderTarget === currentScope ? imageTarget : null
}

export function getBrowserZoomWarningBucket(percent: number | null): number | null {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return null
  if (Math.abs(percent - 100) < 2) return null
  return Math.round(percent / 5) * 5
}

export function resolveVisibleBrowserZoomPercent(
  percent: number | null,
  dismissedBucket: number | null,
): number | null {
  const bucket = getBrowserZoomWarningBucket(percent)
  if (bucket === null || bucket === dismissedBucket) return null
  return percent
}
