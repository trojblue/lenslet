import { isBuiltinSortKey } from './builtinSort'
import type { SortSpec, SortTerm } from './types'

export const MAX_SORT_TERMS = 4

export function sortTerms(sort: SortSpec): SortTerm[] {
  const { thenBy, ...first } = sort
  return thenBy ? [first, ...thenBy] : [first]
}

export function metricSortKeys(sort: SortSpec): string[] {
  return sortTerms(sort).filter(term => term.kind === 'metric').map(term => term.key)
}

export function sortsByRating(sort: SortSpec): boolean {
  return sortTerms(sort).some(term => term.kind === 'builtin' && term.key === 'rating')
}

export function sortFieldId(term: Pick<SortTerm, 'kind' | 'key'>): string {
  return `${term.kind}:${term.key}`
}

export function canCombineSort(term: SortTerm): boolean {
  return term.kind === 'metric' || term.key === 'rating'
}

function normalizeTerm(value: unknown, combined = false): SortTerm | null {
  if (!value || typeof value !== 'object' || Array.isArray(value) || 'thenBy' in value) return null
  const { kind, key, dir } = value as Partial<SortTerm>
  if (dir !== 'asc' && dir !== 'desc') return null
  if (typeof key !== 'string' || !key.trim()) return null
  if (combined && (key !== key.trim() || Object.keys(value).length !== 3)) return null
  if (kind === 'builtin' && isBuiltinSortKey(key)) return { kind, key, dir }
  if (kind === 'metric') return { kind, key: key.trim(), dir }
  return null
}

// Keep every term or reject the order. Dropping just a malformed tie-breaker
// would make a pasted link and its source disagree about image positions.
export function sortFromTerms(terms: readonly unknown[]): SortSpec | null {
  if (!terms.length || terms.length > MAX_SORT_TERMS) return null
  const fields = new Set<string>()
  const normalized: SortTerm[] = []
  for (const value of terms) {
    const term = normalizeTerm(value, terms.length > 1)
    if (!term || (terms.length > 1 && !canCombineSort(term))) return null
    const field = sortFieldId(term)
    if (fields.has(field)) return null
    fields.add(field)
    normalized.push(term)
  }
  const [first, ...thenBy] = normalized
  return thenBy.length ? { ...first, thenBy } : first
}

export function normalizeSortSpec(value: unknown): SortSpec | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { thenBy, ...first } = value as Record<string, unknown>
  if (thenBy === undefined) return normalizeTerm(first)
  if (!Array.isArray(thenBy) || !thenBy.length || thenBy.length >= MAX_SORT_TERMS) return null
  return sortFromTerms([first, ...thenBy])
}

export function sortIdentity(sort: SortSpec): string {
  return JSON.stringify(sortTerms(sort).map(({ kind, key, dir }) => [kind, key, dir]))
}

export function sameSort(a: SortSpec, b: SortSpec): boolean {
  return a === b || sortIdentity(a) === sortIdentity(b)
}
