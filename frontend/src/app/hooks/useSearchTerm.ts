import { useCallback, useEffect, useLayoutEffect, useState } from 'react'

/** Only typing waits for the debounce. History and saved views restore their query atomically. */
export function useSearchTerm(initial: string) {
  const [query, setQuery] = useState(initial)
  const [requestedQuery, setRequestedQuery] = useState(initial)
  const restoreQuery = useCallback((value: string) => {
    setQuery(value)
    setRequestedQuery(value)
  }, [])

  useEffect(() => {
    if (query === requestedQuery) return
    const timer = window.setTimeout(() => setRequestedQuery(query), 250)
    return () => window.clearTimeout(timer)
  }, [query, requestedQuery])

  return { query, setQuery, requestedQuery, restoreQuery }
}

// Enter commits immediately, but only the new, visible results may take
// focus. Typing again or leaving the field cancels the handoff.
export function useSearchSubmission(
  query: string,
  commit: (query: string) => void,
  pending: boolean,
  focusResults: (() => void) | undefined,
) {
  const [request, setRequest] = useState<{ field: HTMLInputElement; value: string } | null>(null)
  useLayoutEffect(() => {
    if (!request) return
    const { field, value } = request
    if (value === query && field === document.activeElement) {
      if (pending) {
        const cancel = () => setRequest(null)
        field.addEventListener('blur', cancel)
        // An IME can start editing before the field's text changes.
        field.addEventListener('compositionstart', cancel)
        return () => {
          field.removeEventListener('blur', cancel)
          field.removeEventListener('compositionstart', cancel)
        }
      }
      focusResults?.()
    }
    setRequest(null)
  }, [request, query, pending, focusResults])

  return useCallback((field: HTMLInputElement) => {
    commit(field.value)
    setRequest({ field, value: field.value })
  }, [commit])
}
