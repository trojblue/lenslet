import { describe, expect, it } from 'vitest'
import type { ViewMode } from '../../../../lib/types'
import { createGridOrder } from '../../model/gridMediaWindow'
import { getGridHeight } from '../../model/virtualGridLayout'
import { getReorderedFocusTop } from '../useGridReflow'

function frame(paths: string[], viewMode: ViewMode, top = 0, width = 210) {
  const options = { viewMode, gap: 10, captionH: 30, targetCell: 100, aspect: { w: 1, h: 1 } }
  const items = paths.map(path => ({ path, width: 100, height: 100, size: 200 }))
  return { ...createGridOrder(items).measure(width, options), top, height: 210, inset: 10, virtualRows: [] }
}

describe('keyboard focus after a live gallery reorder', () => {
  it('reuses rows for edits until a layout or thumbnail input changes', () => {
    const { items } = frame(['a', 'b'], 'adaptive')
    const order = createGridOrder(items)
    const edited = { ...items[1], star: 4, notes: 'Approved' }
    expect(order.matches([items[0], edited])).toBe(true)
    expect(order.matches([edited, items[0]])).toBe(false)
    expect(order.matches([items[0]])).toBe(false)
    const local = { source_kind: 'local', mode: 'local_streaming', proxy_available: true } as const
    const remote = { ...local, source_kind: 'http', mode: 'backend_proxy_required' } as const
    const first = { ...items[0], original_media: local }
    expect(createGridOrder([first, { ...edited, original_media: local }]).localOnly).toBe(true)
    for (const original_media of [undefined, remote]) {
      expect(createGridOrder([first, { ...edited, original_media }]).localOnly).toBe(false)
    }
    for (const change of [{ width: 80 }, { height: 80 }, { size: 0 }, { original_media: local }]) {
      expect(order.matches([items[0], { ...edited, ...change }])).toBe(false)
    }
  })

  it('shares the prepared measurements until the viewport or view changes', () => {
    const { items, options } = frame(['c', 'b', 'a'], 'adaptive')
    const order = createGridOrder(items)
    const prepared = order.measure(210, options)
    expect(order.measure(210, options)).toBe(prepared)
    const resized = order.measure(400, options)
    expect(resized.layout).not.toBe(prepared.layout)
    expect(resized.pathToIndex).toBe(prepared.pathToIndex)
    expect(order.measure(400, { ...options, viewMode: 'grid' }).layout.mode).toBe('grid')
    expect(createGridOrder([...items].reverse()).pathToIndex.get('a')).toBe(0)
    expect(order.pathToIndex.get('a')).toBe(2)
  })

  it('keeps the focused caption visible when a new page fills out the trailing row', () => {
    const before = frame(['a', 'b', 'c'], 'adaptive', 90, 230)
    const after = frame(['a', 'b', 'c', 'd', 'e'], 'adaptive', 90, 230)
    expect(getReorderedFocusTop(before, after, 'c', 200)).toBe(100)
    expect(getReorderedFocusTop({ ...before, top: 20 }, after, 'c', 200)).toBeNull()
  })

  it('reveals the neighboring caption when a rating removes the last photo', () => {
    const before = frame(['a', 'b', 'c', 'd'], 'adaptive', 50, 180)
    const after = frame(['a', 'b', 'c'], 'adaptive', 50, 180)
    expect(getReorderedFocusTop(before, after, 'd', 200)).toBe(65)
    expect(getReorderedFocusTop(before, after, 'd', 130)).toBe(130)
    expect(getReorderedFocusTop({ ...before, top: 0 }, after, 'd', 200)).toBeNull()
    const relocated = frame(['c', 'a', 'b'], 'adaptive', 50, 180)
    expect(getReorderedFocusTop(before, relocated, 'd', 200)).toBeNull()
  })

  it.each(['grid', 'adaptive'] as const)('follows the active photo to either end in %s', mode => {
    const first = frame(['a', 'b', 'c', 'd', 'e', 'f'], mode)
    const last = frame(['b', 'c', 'd', 'e', 'f', 'a'], mode, 220)
    expect(getGridHeight(last.layout, last.adaptiveRowMeta)).toBe(420)
    expect(getReorderedFocusTop(first, last, 'a', 200)).toBe(220)
    expect(getReorderedFocusTop(last, first, 'a', 200)).toBe(0)
    expect(getReorderedFocusTop(first, first, 'a', 200)).toBeNull()
    expect(getReorderedFocusTop(first, frame(['b', 'c'], mode), 'a', 200)).toBeNull()

    // A trailing caption can still be mounted after the user scrolls away.
    expect(getReorderedFocusTop({ ...first, top: 110 }, last, 'a', 200)).toBeNull()
    expect(getReorderedFocusTop(last, first, 'b', 200)).toBeNull()
  })
})
