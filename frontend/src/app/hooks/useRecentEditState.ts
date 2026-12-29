import { useCallback, useEffect, useMemo, useState } from 'react'
import { LAST_EDIT_RELATIVE_MS, RECENT_EDIT_FLASH_MS } from '../../lib/constants'
import { formatAbsoluteTime, formatRelativeTime, parseTimestampMs } from '../../lib/util'

export function formatTimestampLabel(timestampMs: number, nowMs: number): string {
  if (nowMs - timestampMs < LAST_EDIT_RELATIVE_MS) {
    return formatRelativeTime(timestampMs, nowMs)
  }
  return formatAbsoluteTime(timestampMs)
}

export function useRecentEditState() {
  const [lastEditedAt, setLastEditedAt] = useState<number | null>(null)
  const [recentEditAt, setRecentEditAt] = useState<number | null>(null)
  const [recentEditActive, setRecentEditActive] = useState(false)
  const [lastEditedNow, setLastEditedNow] = useState(() => Date.now())

  useEffect(() => {
    if (recentEditAt == null) {
      setRecentEditActive(false)
      return
    }
    setRecentEditActive(true)
    const id = window.setTimeout(() => setRecentEditActive(false), RECENT_EDIT_FLASH_MS)
    return () => window.clearTimeout(id)
  }, [recentEditAt])

  useEffect(() => {
    if (lastEditedAt == null) return
    setLastEditedNow(Date.now())
    const id = window.setInterval(() => setLastEditedNow(Date.now()), 10_000)
    return () => window.clearInterval(id)
  }, [lastEditedAt])

  const updateLastEdited = useCallback((updatedAt?: string | null) => {
    const now = Date.now()
    // A peer clock can run ahead and events can arrive out of order.
    const edited = Math.min(now, parseTimestampMs(updatedAt) ?? now)
    setLastEditedAt(prev => Math.max(prev ?? edited, edited))
    setRecentEditAt(now)
    setLastEditedNow(now)
  }, [])

  const lastEditedLabel = useMemo(
    () => lastEditedAt == null ? 'No edits yet.' : formatTimestampLabel(lastEditedAt, lastEditedNow),
    [lastEditedAt, lastEditedNow],
  )

  return {
    recentEditActive,
    hasEdits: lastEditedAt != null,
    lastEditedNow,
    lastEditedLabel,
    updateLastEdited,
  }
}
