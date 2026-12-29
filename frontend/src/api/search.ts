const ROOT_SCOPE_PATH = '/'

export function normalizeSearchQuery(query: string): string {
  return query.trim().replace(/\s+/g, ' ')
}

export function normalizeSearchScopePath(path: string): string {
  // Rooted paths come from the gallery. Spaces can be part of the folder name.
  const scope = path.startsWith(ROOT_SCOPE_PATH) ? path : path.trim()
  return scope.startsWith(ROOT_SCOPE_PATH) ? scope : `${ROOT_SCOPE_PATH}${scope}`
}

export function buildCanonicalSearchRequest(query: string, path: string) {
  const normalizedQuery = normalizeSearchQuery(query)
  if (!normalizedQuery) return null
  return {
    q: normalizedQuery,
    path: normalizeSearchScopePath(path),
  }
}
