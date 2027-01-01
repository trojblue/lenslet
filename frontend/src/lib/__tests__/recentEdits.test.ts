import { describe, expect, it } from 'vitest'
import { recentEditRows, rememberEdit, type RecentEdit } from '../recentEdits'
import { formatAbsoluteTime } from '../util'

describe('recent edits', () => {
  it('moves the newest edit on each image to the front and evicts older photos first', () => {
    const list = ['/cat', '/dog', '/cat', '/kitten'].reduce<RecentEdit[]>(
      (rows, path, ts) => rememberEdit(rows, path, ts, 2), [],
    )
    expect(list).toEqual([{ path: '/kitten', ts: 3 }, { path: '/cat', ts: 2 }])
  })

  it('preserves the run and shows the current age when the list opens', () => {
    const rows = recentEditRows([
      { path: '/Run 3/cat.jpg', ts: 86_401_000 },
      { path: '/Run 10/cat.jpg', ts: 86_402_000 },
      { path: '/cat.jpg', ts: 3000 },
    ], 86_405_000)
    expect(rows).toEqual([
      { path: '/Run 3/cat.jpg', label: 'Run 3/cat.jpg', timeLabel: '4 seconds ago' },
      { path: '/Run 10/cat.jpg', label: 'Run 10/cat.jpg', timeLabel: '3 seconds ago' },
      { path: '/cat.jpg', label: 'cat.jpg', timeLabel: formatAbsoluteTime(3000) },
    ])
  })
})
