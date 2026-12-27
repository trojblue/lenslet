import { useCallback, useEffect, useState } from 'react'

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
