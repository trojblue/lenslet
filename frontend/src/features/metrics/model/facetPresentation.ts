import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { isDerivedMetricKey } from '../../../lib/metrics'
import type { BrowseItemPayload, ScoreProjectionStatus } from '../../../lib/types'

export type FacetQueryState = 'pending' | 'error' | 'settled'
export type FacetSelection = {
  items: BrowseItemPayload[]
  scoreStatus?: ScoreProjectionStatus
} | 'pending' | 'error'
export type FacetSelectionSize = number | ScoreProjectionStatus

// Present only until this scope has supplied its first field list.
export type FacetSchemaRequest =
  | { state: 'pending' }
  | { state: 'error'; retry: () => void; retrying: boolean }

export type FacetGroup = 'metrics' | 'categoricals'

export type FacetFieldQueryStates = {
  [group in FacetGroup]: Readonly<Record<string, FacetQueryState>>
} & {
  retrying?: boolean
  projectionFailed?: boolean
}

export type FacetFieldState = 'pending' | 'error' | 'empty' | 'ready'
export type FacetDataState = 'absent' | 'empty' | 'ready'
export type FacetResultKey = { rows: string; score: string }
type Scope = string | FacetResultKey

// A formula change invalidates its own scale, even when the score name and
// matching photos stay the same. A different raw field can still be reused.
export function sameFacetResult(previous: Scope, current: Scope, field: string) {
  if (typeof previous === 'string' || typeof current === 'string') return previous === current
  return previous.rows === current.rows && (!isDerivedMetricKey(field) || previous.score === current.score)
}

export type FacetFieldPresentation<T> = {
  key: string
  state: FacetFieldState
  value: T
}

export type FacetFieldPresentationResult<T> = {
  presentation: FacetFieldPresentation<T>
  retained: boolean
}

export const usePrepaintEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

export function resolveFacetFieldPresentation<T>(
  previous: FacetFieldPresentation<T> | null,
  candidate: FacetFieldPresentation<T>,
  compatible = true,
): FacetFieldPresentation<T> {
  return compatible && candidate.state === 'pending' && previous ? previous : candidate
}

export function useFacetFieldPresentation<T>(
  candidate: FacetFieldPresentation<T>,
  resetKey: Scope = 'default',
): {
  presentation: FacetFieldPresentation<T>
  retained: boolean
} {
  const ownerRef = useRef({
    resetKey,
    terminal: candidate.state === 'pending' ? null : candidate,
  })
  const { resetKey: previousKey, terminal: previous } = ownerRef.current
  const terminal = previous && sameFacetResult(previousKey, resetKey, previous.key) ? previous : null
  const presentation = resolveFacetFieldPresentation(terminal, candidate)

  usePrepaintEffect(() => {
    ownerRef.current = { resetKey, terminal: candidate.state === 'pending' ? terminal : candidate }
  }, [candidate, resetKey, terminal])

  return {
    presentation,
    retained: presentation !== candidate,
  }
}

type CachedField<T> = { scope: Scope; field: FacetFieldPresentation<T> }

export function resolveFacetFieldPresentations<T>(
  previous: ReadonlyMap<string, CachedField<T>>,
  candidates: readonly FacetFieldPresentation<T>[],
  scope: Scope,
): Map<string, FacetFieldPresentationResult<T>> {
  return new Map(candidates.map((candidate) => {
    const entry = previous.get(candidate.key)
    const terminal = entry && sameFacetResult(entry.scope, scope, candidate.key) ? entry.field : null
    const presentation = resolveFacetFieldPresentation(terminal, candidate)
    return [candidate.key, { presentation, retained: presentation !== candidate }]
  }))
}

export function useFacetFieldPresentations<T>(
  candidates: readonly FacetFieldPresentation<T>[],
  validKeys: readonly string[],
  scope: Scope,
  resetKey: string,
): Map<string, FacetFieldPresentationResult<T>> {
  // Each offscreen field owns at most one result. A filter may be applied
  // and cleared while the field is out of view. Reuse it on a matching
  // return, but drop the whole cache when the data source changes.
  const terminal = useMemo(() => new Map<string, CachedField<T>>(), [resetKey])
  const presentations = resolveFacetFieldPresentations(terminal, candidates, scope)

  usePrepaintEffect(() => {
    const valid = new Set(validKeys)
    for (const key of terminal.keys()) {
      if (!valid.has(key)) terminal.delete(key)
    }
    for (const field of candidates) {
      if (field.state !== 'pending') terminal.set(field.key, { scope, field })
    }
  }, [candidates, scope, terminal, validKeys])

  return presentations
}

export function facetFieldQueryState(
  fieldStates: FacetFieldQueryStates | undefined,
  kind: FacetGroup,
  key: string,
  fallback: FacetQueryState,
): FacetQueryState {
  if (!fieldStates) return fallback
  return fieldStates[kind][key] ?? 'pending'
}

export function resolveFacetFieldState({
  facetDataState,
  localDataState,
  queryState,
}: {
  facetDataState: FacetDataState
  localDataState: FacetDataState
  queryState: FacetQueryState
}): FacetFieldState {
  if (facetDataState !== 'absent') return facetDataState
  if (localDataState !== 'absent') return localDataState
  if (queryState === 'pending') return 'pending'
  if (queryState === 'error') return 'error'
  return 'empty'
}
