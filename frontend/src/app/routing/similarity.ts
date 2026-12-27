import { sanitizePath } from '../../lib/paths'
import { safeJsonParse } from '../../lib/util'
import { looksPrivate } from './private'

export type SimilarityRoute = {
  folder: string
  path: string
  embedding: string
  limit: number
  minimum: number | null
}

// A private search needs an explicit destination too. A pasted vector result
// must never silently open the unrelated folder behind the search.
export type SimilarityLocation = SimilarityRoute | 'private' | 'invalid' | null

const PARAM = 'similar'

// Only the leading slash of a logical gallery ID is structural. Physical
// sources, external URLs and credentials must stay out of query strings.
function isGalleryId(value: string): boolean {
  return value === sanitizePath(value) && !looksPrivate(value.slice(1))
    && !/^\/(?:Users|home|tmp|private\/var|mnt|Volumes|fsx)\//.test(value)
}

function validRoute(route: SimilarityRoute): boolean {
  const { folder, path, embedding, limit, minimum } = route
  return typeof folder === 'string' && isGalleryId(folder)
    && typeof path === 'string' && path !== '/' && isGalleryId(path)
    && typeof embedding === 'string' && !!embedding.trim() && embedding.length <= 512
    && !embedding.startsWith('/') && !looksPrivate(embedding) && !/[\\\u0000-\u001f]/.test(embedding)
    && Number.isInteger(limit) && limit >= 1 && limit <= 1000
    && (minimum === null || Number.isFinite(minimum))
}

export function readSimilarityLocation(search: string): SimilarityLocation {
  const values = new URLSearchParams(search).getAll(PARAM)
  if (!values.length) return null
  if (values.length !== 1) return 'invalid'
  const [value] = values
  if (value === 'private') return 'private'
  const raw = safeJsonParse<Partial<SimilarityRoute>>(value)
  if (!raw || Object.keys(raw).length !== 5 || typeof raw.path !== 'string' || typeof raw.folder !== 'string'
      || typeof raw.embedding !== 'string' || typeof raw.limit !== 'number'
      || (raw.minimum !== null && typeof raw.minimum !== 'number')) return 'invalid'
  const route = {
    folder: '/' + raw.folder, path: '/' + raw.path, embedding: raw.embedding,
    limit: raw.limit, minimum: raw.minimum,
  }
  return validRoute(route) ? route : 'invalid'
}

export function readSimilarityRoute(search: string): SimilarityRoute | null {
  const location = readSimilarityLocation(search)
  return typeof location === 'object' ? location : null
}

// Only logical gallery IDs belong in links. Never serialize an API request,
// a complete item (which may contain source URLs), or vector data.
export function similarityKey(location: SimilarityLocation): string | null {
  if (!location || typeof location === 'string') return location
  if (!validRoute(location)) return 'private'
  const { folder, path, embedding, limit, minimum } = location
  return JSON.stringify({ folder: folder.slice(1), path: path.slice(1), embedding, limit, minimum })
}

export function withSimilarityRoute(search: string, location: SimilarityLocation): string {
  const params = new URLSearchParams(search)
  const key = similarityKey(location)
  if (key === null) params.delete(PARAM)
  else params.set(PARAM, key)
  const next = params.toString()
  return next ? '?' + next : ''
}
