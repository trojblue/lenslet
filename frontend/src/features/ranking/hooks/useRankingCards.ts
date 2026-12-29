import { useCallback, useLayoutEffect, useReducer, useRef, useState, type FocusEvent, type RefObject } from 'react'
import type { useRankingSession } from './useRankingSession'
import type { useUnrankedPanelSizing } from './useUnrankedPanelSizing'

// Follow a visible selection through reflow, but keep a deliberate scroll
// away from it. A reviewer may need to reach a rank on another row.
export function useRankingViewport(
  workspace: RefObject<HTMLDivElement>,
  selected: string | null,
  { size, thumb, height }: ReturnType<typeof useUnrankedPanelSizing>,
) {
  const [offscreen, setOffscreen] = useState(false)
  const selectedCard = () => workspace.current?.querySelector<HTMLButtonElement>('.ranking-card.is-selected .ranking-card-select')

  // A resize can move the fullscreen action between a photo and the toolbar.
  function restoreFocus({ target, currentTarget, relatedTarget }: FocusEvent<HTMLElement>) {
    if (relatedTarget || !target.matches('.ranking-card-fullscreen, .ranking-open-selected')) return
    if (target.getClientRects().length) return
    const fallback = currentTarget.querySelector<HTMLButtonElement>('.ranking-locate') ?? selectedCard()
    fallback?.focus({ preventScroll: true })
  }

  function checkVisibility() {
    const card = selectedCard()
    const photo = card?.querySelector('.ranking-card-image-shell')
    if (!card || !photo) return
    const { left, top, width, height } = photo.getBoundingClientRect()
    const hit = document.elementFromPoint(left + width / 2, top + height / 2)
    setOffscreen(!card.parentElement?.contains(hit))
  }

  useLayoutEffect(() => { setOffscreen(false) }, [selected])
  useLayoutEffect(() => {
    // The tray and the ranks scroll independently. If both targets are in
    // the same panel, give the focused rank the last word.
    const nearest = { block: 'nearest', inline: 'nearest' } as const
    const rank = workspace.current?.querySelector('.ranking-rank-button:focus-visible')
    if (!offscreen) selectedCard()?.scrollIntoView(nearest)
    rank?.scrollIntoView(nearest)
    if (offscreen || rank) checkVisibility()
  }, [workspace, size, thumb, height])

  return { offscreen, checkVisibility, restoreFocus }
}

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
