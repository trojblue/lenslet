import { describe, expect, it } from 'vitest'
import {
  RANKING_MIN_RANKS_HEIGHT_PX,
  RANKING_MIN_UNRANKED_HEIGHT_PX,
  RANKING_SPLITTER_HEIGHT_PX,
  boardColumns,
  clampUnrankedHeightPx,
  trayLayout,
} from '../layout'

describe('ranking splitter layout clamps', () => {
  it('clamps top section to minimum when requested below bounds', () => {
    const clamped = clampUnrankedHeightPx(80, 760)
    expect(clamped).toBe(RANKING_MIN_UNRANKED_HEIGHT_PX)
  })

  it('clamps top section to maximum while preserving minimum ranks section', () => {
    const available = 760 - RANKING_SPLITTER_HEIGHT_PX
    const expectedMax = available - RANKING_MIN_RANKS_HEIGHT_PX
    const clamped = clampUnrankedHeightPx(999, 760)
    expect(clamped).toBe(expectedMax)
  })

  it('returns requested value when it is inside bounds', () => {
    const clamped = clampUnrankedHeightPx(360, 760)
    expect(clamped).toBe(360)
  })

  it('degrades gracefully on small containers', () => {
    const clamped = clampUnrankedHeightPx(240, 360)
    expect(clamped).toBe(170)
  })

  it('normalizes non-finite input values', () => {
    const clamped = clampUnrankedHeightPx(Number.NaN, Number.NaN)
    expect(clamped).toBe(0)
  })
})

describe('ranking thumbnail layout', () => {
  const laptop = { width: 1346, height: 674, fixedTray: 0 }

  it('keeps small sets together and fits medium sets on two complete rows', () => {
    for (const count of [1, 2, 3, 7, 10, 17]) {
      const { columns, height, thumb } = trayLayout(laptop, count, null, null)
      const rows = Math.ceil(count / columns)
      expect(rows).toBe(count <= 7 ? 1 : 2)
      expect((thumb + 8) * columns + 2).toBeLessThanOrEqual(laptop.width)
      expect((thumb + 30) * rows + 2).toBeLessThanOrEqual(height)
      expect(height).toBeLessThanOrEqual(laptop.height - RANKING_MIN_RANKS_HEIGHT_PX - RANKING_SPLITTER_HEIGHT_PX)
    }
  })

  it('fits two rows of photos above the ranks in a split desktop window', () => {
    for (const width of [581, 620, 800, 1004]) {
      for (const count of [7, 10]) {
        const { columns, height, thumb } = trayLayout({ width, height: 598, fixedTray: 0 }, count, null, null)
        expect(columns * 2).toBeGreaterThanOrEqual(count)
        expect(thumb).toBeGreaterThanOrEqual(100)
        expect((thumb + 30) * 2 + 2).toBeLessThanOrEqual(height)
        expect(height).toBeLessThanOrEqual(598 - RANKING_MIN_RANKS_HEIGHT_PX - RANKING_SPLITTER_HEIGHT_PX)
      }
    }
  })

  it('keeps a seven-photo set visible on a phone or a short window unless the user enlarges it', () => {
    const phone = { width: 376, height: 713, fixedTray: 440 }
    const short = { width: 620, height: 318, fixedTray: 157 }
    for (const size of [phone, short]) {
      const { columns, thumb } = trayLayout(size, 7, null, null)
      expect((thumb + 30) * Math.ceil(7 / columns) + 2).toBeLessThanOrEqual(size.fixedTray)
      expect(thumb).toBeGreaterThanOrEqual(80)
    }
    expect(trayLayout(phone, 7, null, 176)).toMatchObject({ columns: 2, thumb: 176 })
  })

  it('uses the compact review height for larger photos without clipping tied ranks', () => {
    const phone = { width: 376, height: 713, compactReview: true }
    expect(boardColumns(phone, 5, true)).toBe(2)
    expect(boardColumns(phone, 7, true)).toBe(3)
    expect(boardColumns({ ...phone, width: 306, height: 437 }, 10, true)).toBe(4)
  })

  it('keeps two complete rows when one more photo overflows a split window', () => {
    const split = { width: 880, height: 508, fixedTray: 0 }
    const { columns, thumb, height } = trayLayout(split, 17, null, null)
    expect(columns).toBe(8)
    expect(thumb).toBeGreaterThanOrEqual(96)
    expect((thumb + 30) * 2 + 2).toBeLessThanOrEqual(height)
  })

  it('grows sparse sets on a larger screen and fits dense sets without tiny thumbnails', () => {
    const wide = { width: 1900, height: 986, fixedTray: 0 }
    expect(trayLayout(wide, 2, null, null).thumb).toBeGreaterThan(trayLayout(laptop, 2, null, null).thumb)
    for (const size of [wide, laptop, { width: 1260, height: 626, fixedTray: 0 }]) {
      for (const count of [30, 36]) {
        const { columns, height, thumb } = trayLayout(size, count, null, null)
        expect(thumb).toBeGreaterThanOrEqual(96)
        expect((thumb + 30) * Math.ceil(count / columns) + 2).toBeLessThanOrEqual(height)
      }
    }
  })

  it('balances wrapped ranks and uses the full board for review', () => {
    const split = { width: 800, height: 598 }
    expect(boardColumns({ ...split, width: 620 }, 10, false)).toBe(5)
    expect(boardColumns(split, 10, false)).toBe(10)
    expect(boardColumns(laptop, 5, true)).toBe(5)
    expect(boardColumns(laptop, 7, true)).toBe(4)
    expect(boardColumns(laptop, 10, true)).toBe(5)
    expect(boardColumns(laptop, 36, true)).toBe(9)
    expect(boardColumns(split, 36, true)).toBe(6)
    expect(boardColumns({ width: 0, height: 0 }, 10, true)).toBe(1)
  })

  it('fits a completed set in two balanced rows on a short screen', () => {
    for (const width of [306, 376, 586, 630]) {
      const short = { width, height: 306 }
      expect(boardColumns(short, 7, true)).toBe(4)
      expect(boardColumns(short, 10, true)).toBe(5)
    }
  })

  it('clamps restored sizes to a fixed or manual tray and honors them when space returns', () => {
    const phone = { width: 376, height: 708, fixedTray: 374 }
    expect(trayLayout(phone, 30, 480, 424).thumb).toBeLessThanOrEqual(phone.fixedTray - 32)
    expect(trayLayout(laptop, 30, 120, 424).thumb).toBeLessThanOrEqual(120 - 10)
    expect(trayLayout(laptop, 30, 480, 424)).toMatchObject({ thumb: 424, height: 480 })
  })
})
