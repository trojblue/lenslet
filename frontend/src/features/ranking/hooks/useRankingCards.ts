import { useCallback, useLayoutEffect, useReducer, useRef } from 'react'
import type { useRankingSession } from './useRankingSession'

// Keep focus on the selected card when an edit moves it to a new column,
// or when switching sets replaces the whole board. Leave boot focus alone.
export function useRankingCards({ currentInstance, sessionsRef }: ReturnType<typeof useRankingSession>) {
  const cards = useRef(new Map<string, HTMLButtonElement>())
  const mounted = useRef(false)
  const [request, focusSelected] = useReducer((value: number) => value + 1, 0)
  const register = useCallback((id: string, element: HTMLButtonElement | null) => {
    if (element) cards.current.set(id, element)
    else cards.current.delete(id)
  }, [])
  const thumbnail = useCallback((id: string) => (
    cards.current.get(id)?.querySelector<HTMLImageElement>('img[data-thumbnail-reveal="decoded"]')
  ), [])
  useLayoutEffect(() => {
    if (!currentInstance) return
    const { selectedImageId: id, unranked } = sessionsRef.current[currentInstance.instance_id].board
    const button = id ? cards.current.get(id) : null
    // A completed set can start with many empty rank columns. Reveal the
    // first assigned photo on resume without taking keyboard focus at boot.
    if (mounted.current || !unranked.length) {
      button?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    if (mounted.current) button?.focus({ preventScroll: true })
    mounted.current = true
  }, [currentInstance, request, sessionsRef])
  return { register, focusSelected, thumbnail }
}
