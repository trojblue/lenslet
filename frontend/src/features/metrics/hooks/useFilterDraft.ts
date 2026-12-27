import { useCallback, useState } from 'react'
import { usePrepaintEffect } from '../model/facetPresentation'

export type FilterDraft<T> = { filterIdentity: string | null; value: T }

export function projectFilterDraft<T>(
  committed: T,
  filterIdentity: string,
  draft: FilterDraft<T> | null,
): T {
  return draft && (draft.filterIdentity === null || draft.filterIdentity === filterIdentity)
    ? draft.value
    : committed
}

// Clear and history navigation retire rejected edits to the old filter.
// Keep an in-progress edit until the user commits or cancels it.
export function useFilterDraft<T>(
  filterIdentity: string,
  initial: T,
  fields?: Map<string, FilterDraft<T>>,
  field = '',
) {
  const [draft, setDraft] = useState(() => fields?.get(field) ?? null)
  if (draft?.filterIdentity != null && draft.filterIdentity !== filterIdentity) setDraft(null)
  // Virtualized fields unmount when they leave the viewport. Retain only
  // edits, so a restored card always reads live committed values otherwise.
  usePrepaintEffect(() => {
    if (draft) fields?.set(field, draft)
    else fields?.delete(field)
  }, [draft, field, fields])
  const update = useCallback((value: T | null, editing = false) => {
    setDraft(value === null ? null : { filterIdentity: editing ? null : filterIdentity, value })
  }, [filterIdentity])
  return [projectFilterDraft(initial, filterIdentity, draft), update] as const
}
