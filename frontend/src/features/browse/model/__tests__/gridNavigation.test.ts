import { describe, expect, it } from 'vitest'
import type { BrowseItemPayload } from '../../../../lib/types'
import type { VirtualGridLayout } from '../virtualGridLayout'
import { getGridNavigationIndex } from '../gridNavigation'

const flat: VirtualGridLayout = {
  mode: 'grid', columns: 2, cellW: 90, mediaH: 60, rowH: 100, rowCount: 3,
}

function navigate(index: number, key: string, layout = flat, boundary = false) {
  return getGridNavigationIndex({ count: 5, index, layout, key, boundary, gap: 10, viewportHeight: 315 })
}

describe('gallery keyboard navigation', () => {
  it('moves in reading order, clamps at bounds and ignores events outside the grid', () => {
    expect(navigate(0, 'ArrowRight')).toBe(1)
    expect(navigate(0, 'ArrowDown')).toBe(2)
    expect(navigate(3, 'ArrowUp')).toBe(1)
    expect(navigate(4, 'ArrowLeft')).toBe(3)
    expect(navigate(1, 'D')).toBe(2)
    expect(navigate(1, 'A')).toBe(0)
    expect(navigate(0, 'ArrowLeft')).toBe(0)
    expect(navigate(4, 'ArrowDown')).toBe(4)
    expect(navigate(-1, 'ArrowDown')).toBeNull()
    expect(navigate(1, 'Tab')).toBeNull()
  })

  it('uses the row edges or the loaded range, including an incomplete final row', () => {
    expect(navigate(3, 'Home')).toBe(2)
    expect(navigate(2, 'End')).toBe(3)
    expect(navigate(4, 'End')).toBe(4)
    expect(navigate(2, 'Home', flat, true)).toBe(0)
    expect(navigate(2, 'End', flat, true)).toBe(4)
    expect(navigate(1, 'PageDown')).toBe(4)
    expect(navigate(4, 'PageUp')).toBe(0)
  })

  it('follows the nearest image in justified rows and pages by actual row height', () => {
    let n = 0
    const layout: VirtualGridLayout = {
      mode: 'adaptive',
      rows: [[40, 150], [145, 45], [200]].map((widths, index) => ({
        index, height: index === 2 ? 200 : 100, imageH: index === 2 ? 160 : 60,
        items: widths.map(displayW => ({
          originalIndex: n++, displayW, displayH: 60, item: {} as BrowseItemPayload,
        })),
      })),
    }
    expect(navigate(1, 'ArrowDown', layout)).toBe(2)
    expect(navigate(3, 'ArrowUp', layout)).toBe(1)
    expect(navigate(1, 'PageDown', layout)).toBe(2)
    expect(navigate(3, 'PageDown', layout)).toBe(4)
    expect(navigate(4, 'PageUp', layout)).toBe(2)
    expect(navigate(3, 'Home', layout)).toBe(2)
    expect(navigate(4, 'End', layout)).toBe(4)
  })
})
