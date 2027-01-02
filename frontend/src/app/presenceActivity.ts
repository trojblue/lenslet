import { useCallback, useEffect, useRef, useState } from 'react'
import { ITEM_HIGHLIGHT_MIN_VISIBLE_MS } from '../lib/constants'
import { rememberEdit, type RecentEdit } from '../lib/recentEdits'
import { parseTimestampMs } from '../lib/util'

const MAX_OFF_VIEW_ACTIVITY = 6
const MAX_RECENT_TOUCHES = 10

function pruneVisibleEntries(activity: RecentEdit[], visiblePaths: Set<string>): RecentEdit[] {
  if (!activity.length) return activity
  const next = activity.filter((entry) => !visiblePaths.has(entry.path))
  return next.length === activity.length ? activity : next
}

export function usePresenceActivity(visibleItemPaths: string[]) {
  const [offViewActivity, setOffViewActivity] = useState<RecentEdit[]>([])
  const [recentTouches, setRecentTouches] = useState<RecentEdit[]>([])
  const [highlightedPaths, setHighlightedPaths] = useState(() => new Set<string>())
  const highlightTimersRef = useRef(new Map<string, number>())
  const visibleFilteredPathsRef = useRef(visibleItemPaths)
  const visibleViewportPathsRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    const timers = highlightTimersRef.current
    return () => {
      for (const timeout of timers.values()) window.clearTimeout(timeout)
      timers.clear()
    }
  }, [])

  useEffect(() => {
    visibleFilteredPathsRef.current = visibleItemPaths
    setOffViewActivity((previous) =>
      pruneVisibleEntries(previous, visibleViewportPathsRef.current),
    )
  }, [visibleItemPaths])

  const onVisiblePathsChange = useCallback((paths: Set<string>) => {
    visibleViewportPathsRef.current = paths
    setOffViewActivity((previous) => pruneVisibleEntries(previous, paths))
  }, [])

  const markRecentActivity = useCallback((path: string) => {
    const now = Date.now()
    const inVisibleViewport =
      visibleViewportPathsRef.current.has(path) &&
      visibleFilteredPathsRef.current.includes(path)
    if (!inVisibleViewport) {
      setOffViewActivity((previous) =>
        rememberEdit(previous, path, now, MAX_OFF_VIEW_ACTIVITY),
      )
    }

    // Only accepted edits reach here. Server event numbers can repeat
    // after a restart, and another edit renews the same photo's highlight.
    const timers = highlightTimersRef.current
    window.clearTimeout(timers.get(path))
    setHighlightedPaths(previous => previous.has(path) ? previous : new Set(previous).add(path))
    timers.set(path, window.setTimeout(() => {
      timers.delete(path)
      setHighlightedPaths(previous => {
        const next = new Set(previous)
        next.delete(path)
        return next
      })
    }, ITEM_HIGHLIGHT_MIN_VISIBLE_MS))
  }, [])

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
    highlightedPaths,
    onVisiblePathsChange,
    markRecentActivity,
    markRecentTouch,
    clearOffViewActivity,
  }
}
