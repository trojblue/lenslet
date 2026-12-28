import { describe, expect, it } from 'vitest'
import { gridSelectionChange, selectGridRange } from '../gridSelection'

const items = ['a', 'b', 'c', 'd', 'e', 'f'].map(path => ({ path }))
const pathToIndex = new Map(items.map(({ path }, index) => [path, index]))
const page = { items, pathToIndex }

describe('gallery selection gestures', () => {
  const picks = {
    ...page, multiSelectMode: true, selected: ['d', 'a'], range: { anchor: 'a' }, from: 'a', to: 'c',
  }

  it('keeps ordered picks through Select mode navigation and toggles only the focused photo', () => {
    expect(gridSelectionChange({ ...picks, source: 'move' })).toBeNull()
    expect(gridSelectionChange({ ...picks, source: 'move', additive: true })).toBeNull()
    for (const source of ['space', 'click'] as const) {
      expect(gridSelectionChange({ ...picks, source })).toEqual({
        paths: ['d', 'a', 'c'], range: { anchor: 'c' },
      })
      expect(gridSelectionChange({ ...picks, source, to: 'a' })?.paths).toEqual(['d'])
    }
  })

  it.each([true, false])('uses the same Shift range for clicks and moves in Select mode %s', multiSelectMode => {
    for (const source of ['click', 'move'] as const) {
      const range = { ...picks, source, from: 'b', shift: true, multiSelectMode }
      expect(gridSelectionChange(range)?.paths).toEqual(['a', 'b', 'c'])
      expect(gridSelectionChange({ ...range, additive: true })?.paths).toEqual(['d', 'a', 'b', 'c'])
    }
  })

  it('keeps normal browsing selection and modifier-click behavior', () => {
    const normal = { ...picks, multiSelectMode: false }
    expect(gridSelectionChange({ ...normal, source: 'move' })?.paths).toEqual(['c'])
    expect(gridSelectionChange({ ...normal, source: 'move', additive: true })).toBeNull()
    expect(gridSelectionChange({ ...normal, source: 'space' })?.paths).toEqual(['d', 'a', 'c'])
    expect(gridSelectionChange({ ...normal, source: 'click' })?.paths).toEqual(['c'])
    expect(gridSelectionChange({ ...normal, source: 'click', additive: true })?.paths).toEqual(['d', 'a', 'c'])
  })
})

describe('gallery range selection', () => {
  it('uses the last toggle even if it removed the only selected photo', () => {
    const picked = selectGridRange({
      ...page, selected: [], range: { anchor: 'd' }, from: 'f', to: 'f', gesture: 'replace',
    })
    expect(picked.paths).toEqual(['d', 'e', 'f'])
  })

  it('keeps the earlier picks when shrinking an added keyboard range past its starting point', () => {
    const initial = {
      ...page, selected: ['b', 'd'], range: { anchor: 'd' }, gesture: 'addWithArrows' as const,
    }
    const right = selectGridRange({ ...initial, from: 'd', to: 'f' })
    expect(right.paths).toEqual(['b', 'd', 'e', 'f'])
    const left = selectGridRange({ ...initial, from: 'f', to: 'c', selected: right.paths, range: right.range })
    expect(left.paths).toEqual(['b', 'd', 'c'])
  })

  it('keeps off-page picks and starts the next range at the new photo', () => {
    const first = selectGridRange({
      ...page, selected: ['x', 'y'], range: { anchor: 'y' }, from: 'x', to: 'b', gesture: 'add',
    })
    expect(first.paths).toEqual(['x', 'y', 'b'])
    const next = selectGridRange({
      ...page, selected: first.paths, range: first.range, from: 'x', to: 'd', gesture: 'add',
    })
    expect(next.paths).toEqual(['x', 'y', 'b', 'c', 'd'])
    const focused = selectGridRange({
      ...page, selected: ['x', 'y'], range: { anchor: 'y' }, from: 'a', to: 'b', gesture: 'addWithArrows',
    })
    expect(focused.paths).toEqual(['x', 'y', 'a', 'b'])
  })
})
