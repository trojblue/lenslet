import { LAST_EDIT_RELATIVE_MS } from './constants'
import { galleryPathLabel } from './imageLabels'
import { formatAbsoluteTime, formatRelativeTime } from './util'

export type RecentEdit = { path: string; ts: number }

export function rememberEdit(entries: RecentEdit[], path: string, ts: number, limit: number): RecentEdit[] {
  return [{ path, ts }, ...entries.filter(entry => entry.path !== path)].slice(0, limit)
}

export function recentEditRows(entries: RecentEdit[], now: number) {
  return entries.map(({ path, ts }) => ({
    path,
    label: galleryPathLabel(path),
    timeLabel: now - ts < LAST_EDIT_RELATIVE_MS ? formatRelativeTime(ts, now) : formatAbsoluteTime(ts),
  }))
}
