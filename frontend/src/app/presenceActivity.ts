import { useCallback, useEffect, useRef, useState } from 'react'
import { ITEM_HIGHLIGHT_MIN_VISIBLE_MS, RECENT_EDIT_FLASH_MS } from '../lib/constants'
import { rememberEdit, type RecentEdit } from '../lib/recentEdits'
import { parseTimestampMs } from '../lib/util'

const MAX_HIGHLIGHT_EVENT_IDS = 2048
const MAX_OFF_VIEW_ACTIVITY = 6
const MAX_RECENT_TOUCHES = 10

function pruneVisibleEntries(activity: RecentEdit[], visiblePaths: Set<string>): RecentEdit[] {
  const next = activity.filter((entry) => !visiblePaths.has(entry.path))
  return next.length === activity.length ? activity : next
}

export function usePresenceActivity(visibleItemPaths: string[]) {
  const [offViewActivity, setOffViewActivity] = useState<RecentEdit[]>([])
  const [recentTouches, setRecentTouches] = useState<RecentEdit[]>([])
  const [expired, setExpired] = useState<RecentEdit>()
  const newest = recentTouches[0]
  const [highlightedPaths, setHighlightedPaths] = useState(() => new Map<string, string>())
  const highlightTimersRef = useRef<Map<string, number>>(new Map())
  const seenHighlightEventIdsRef = useRef<Set<number>>(new Set())
  const visibleFilteredPathsRef = useRef(visibleItemPaths)
  const visibleViewportPathsRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    if (!newest) return
    const id = window.setTimeout(() => setExpired(newest), RECENT_EDIT_FLASH_MS)
    return () => window.clearTimeout(id)
  }, [newest])

  useEffect(() => {
    return () => {
      for (const timeoutId of highlightTimersRef.current.values()) {
        window.clearTimeout(timeoutId)
      }
      highlightTimersRef.current.clear()
      seenHighlightEventIdsRef.current.clear()
    }
  }, [])

  useEffect(() => {
    visibleFilteredPathsRef.current = visibleItemPaths
    setOffViewActivity((previous) =>
      pruneVisibleEntries(previous, visibleViewportPathsRef.current),
    )
  }, [visibleItemPaths])

  const markHighlight = useCallback((path: string, eventId: number | null) => {
    if (eventId != null) {
      const seen = seenHighlightEventIdsRef.current
      if (seen.has(eventId)) return
      seen.add(eventId)
      if (seen.size > MAX_HIGHLIGHT_EVENT_IDS) {
        const oldestId = seen.values().next().value
        if (oldestId != null) seen.delete(oldestId)
      }
    }

    const highlightKey = eventId != null
      ? `event:${eventId}`
      : `event:${path}:${Date.now()}`

    setHighlightedPaths((previous) => {
      if (previous.get(path) === highlightKey) return previous
      const next = new Map(previous)
      next.set(path, highlightKey)
      return next
    })

    const timers = highlightTimersRef.current
    const existing = timers.get(path)
    if (existing != null) window.clearTimeout(existing)
    const timeoutId = window.setTimeout(() => {
      setHighlightedPaths((previous) => {
        if (previous.get(path) !== highlightKey) return previous
        const next = new Map(previous)
        next.delete(path)
        return next
      })
      timers.delete(path)
    }, ITEM_HIGHLIGHT_MIN_VISIBLE_MS)
    timers.set(path, timeoutId)
  }, [])

  const onVisiblePathsChange = useCallback((paths: Set<string>) => {
    visibleViewportPathsRef.current = paths
    setOffViewActivity((previous) => pruneVisibleEntries(previous, paths))
  }, [])

  const markRecentActivity = useCallback((path: string, eventId: number | null) => {
    const now = Date.now()
    const inVisibleViewport =
      visibleViewportPathsRef.current.has(path) &&
      visibleFilteredPathsRef.current.includes(path)
    if (!inVisibleViewport) {
      setOffViewActivity((previous) =>
        rememberEdit(previous, path, now, MAX_OFF_VIEW_ACTIVITY),
      )
    }
    markHighlight(path, eventId)
  }, [markHighlight])

  const markRecentTouch = useCallback((path: string, updatedAt?: string | null) => {
    const now = Date.now()
    const ts = Math.min(now, parseTimestampMs(updatedAt) ?? now)
    setRecentTouches((previous) => rememberEdit(previous, path, ts, MAX_RECENT_TOUCHES))
  }, [])

  const clearOffViewActivity = useCallback(() => {
    setOffViewActivity([])
  }, [])

  return {
    offViewActivity,
    recentTouches,
    recentEditActive: newest !== expired,
    highlightedPaths,
    onVisiblePathsChange,
    markRecentActivity,
    markRecentTouch,
    clearOffViewActivity,
  }
}
