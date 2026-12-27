import { describe, expect, it } from 'vitest'
import { recentUpdatePaths, buildRecentTouchesDisplay, type RecentActivity } from '../presenceActivity'

describe('presenceActivity helpers', () => {
  it('builds a review list with one entry per updated image', () => {
    const activity: RecentActivity[] = [
      { path: '/set/cat.jpg', ts: 10, kind: 'item-updated' },
      { path: '/set/cat.jpg', ts: 11, kind: 'metrics-updated' },
      { path: '/set/dog.jpg', ts: 12, kind: 'item-updated' },
      { path: '/set/missing.jpg', ts: 13, kind: 'item-updated' },
    ]
    expect(recentUpdatePaths(activity)).toEqual(['/set/cat.jpg', '/set/dog.jpg', '/set/missing.jpg'])
    expect(recentUpdatePaths([])).toEqual([])
  })

  it('keeps the run visible in recent edits even when neither photo is loaded', () => {
    const activity: RecentActivity[] = [
      { path: '/Run 3/cat.jpg', ts: 1000, kind: 'item-updated' },
      { path: '/Run 10/cat.jpg', ts: 2000, kind: 'metrics-updated' },
      { path: '/cat.jpg', ts: 3000, kind: 'item-updated' },
    ]
    const rows = buildRecentTouchesDisplay(activity, 5000, (ts, now) => `${now - ts}ms`)
    expect(rows).toEqual([
      { path: '/Run 3/cat.jpg', label: 'Run 3/cat.jpg', timeLabel: '4000ms' },
      { path: '/Run 10/cat.jpg', label: 'Run 10/cat.jpg', timeLabel: '3000ms' },
      { path: '/cat.jpg', label: 'cat.jpg', timeLabel: '2000ms' },
    ])
  })
})
