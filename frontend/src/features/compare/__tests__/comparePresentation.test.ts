import { describe, expect, it } from 'vitest'
import { fitImageToContainer } from '../../../lib/imageTransform'
import { browserDecodeMediaError } from '../../../lib/mediaResourceState'
import {
  compareFitLabel,
  compareImageLayers,
  compareLabels,
  comparePairCanCommit,
  compareResource,
  compareZoomDetail,
  retainDecodedResources,
  selectDecodedCompareResource,
} from '../comparePresentation'

describe('comparison zoom', () => {
  const stage = { width: 683, height: 572 }
  const a = fitImageToContainer(stage, { width: 900, height: 650 })
  const b = fitImageToContainer(stage, { width: 1000, height: 820 })
  const full = compareResource('/original', 'blob:full', 'full')
  const preview = compareResource('/preview', 'blob:thumbnail', 'thumbnail')

  it('distinguishes the shared fit factor from the original pixel scales', () => {
    expect(compareFitLabel(1)).toBe('Fit')
    expect(compareZoomDetail(full, full, { a, b })).toBe('A at 76% and B at 68% of original size.')
    const zoomed = { ...b, scale: 1.2 }
    expect(compareFitLabel(zoomed.scale)).toBe('1.2× fit')
    expect(compareZoomDetail(full, full, { a: zoomed, b: zoomed })).toBe('Both images at 82% of original size.')
    expect(compareFitLabel(1.728)).toBe('1.73× fit')
    expect(compareFitLabel(0.05)).toBe('0.05× fit')
  })

  it('never reports preview pixels or a missing side as original size', () => {
    expect(compareZoomDetail(preview, full, { a, b })).toBe('A preview. B at 68% of original size.')
    expect(compareZoomDetail(full, null, { a, b: a })).toBe('A at 76% of original size. B unavailable.')
    expect(compareZoomDetail(preview, preview, { a, b })).not.toContain('%')
  })
})

describe('compare pair presentation', () => {
  it('keeps distinct filenames short and removes shared folders from duplicate names', () => {
    expect(compareLabels('/trip/day 1/a.jpg', '/trip/day 1/b.jpg')).toEqual({ A: 'a.jpg', B: 'b.jpg' })
    expect(compareLabels('/set/trip/day 1/photo.jpg', '/set/trip/day 2/photo.jpg'))
      .toEqual({ A: 'day 1/photo.jpg', B: 'day 2/photo.jpg' })
    expect(compareLabels('/trip/photo.jpg', '/trip/export/photo.jpg'))
      .toEqual({ A: 'photo.jpg', B: 'export/photo.jpg' })
  })

  it('uses the decoded node once through preview, original and navigation', () => {
    const preview = compareResource('/photo', 'blob:preview', 'thumbnail')!
    const full = compareResource('/photo', 'blob:full', 'full')!
    const next = compareResource('/next', 'blob:next', 'full')!
    expect(compareImageLayers(null, full, preview)).toEqual([full, preview])
    expect(compareImageLayers(preview, full, preview)).toEqual([preview, full])
    expect(compareImageLayers(full, full, null)).toEqual([full])
    expect(compareImageLayers(full, next, null)).toEqual([full, next])
  })

  it('prefers a decoded full resource and otherwise uses a decoded thumbnail', () => {
    const size = { width: 900, height: 700 }
    const full = { ...compareResource('/a.jpg', 'blob:full-a', 'full')!, size }
    const thumb = { ...compareResource('/a.jpg', 'blob:thumb-a', 'thumbnail')!, size }
    const ready = new Map([[thumb.identity, thumb]])
    expect(selectDecodedCompareResource(full, thumb, ready)).toBe(thumb)
    ready.set(full.identity, full)
    expect(selectDecodedCompareResource(full, thumb, ready)).toBe(full)
  })

  it('does not expose undecoded candidate resources', () => {
    const full = compareResource('/a.jpg', 'blob:full-a', 'full')
    expect(selectDecodedCompareResource(full, null, new Map())).toBeNull()
  })

  it('keeps the last pair while a failed original can still show a late preview', () => {
    const pending = { resource: null, error: null, unsupported: null, previewFailed: false }
    const ready = { ...pending, resource: compareResource('/a.jpg', 'blob:a', 'full') }
    const failed = { ...pending, error: browserDecodeMediaError() }
    expect(comparePairCanCommit(ready, pending)).toBe(false)
    expect(comparePairCanCommit(ready, failed)).toBe(false)
    expect(comparePairCanCommit(ready, { ...failed, previewFailed: true })).toBe(true)
    const preview = compareResource('/b.jpg', 'blob:b', 'thumbnail')
    expect(comparePairCanCommit(ready, { ...failed, resource: preview })).toBe(true)
    expect(comparePairCanCommit({ ...pending, previewFailed: true }, ready)).toBe(false)
  })

  it('retains decoded readiness for an unchanged side while dropping stale resources', () => {
    const unchanged = compareResource('/same.jpg', 'blob:same', 'full')
    const stale = compareResource('/old.jpg', 'blob:old', 'full')
    const next = compareResource('/next.jpg', 'blob:next', 'full')
    const retained = retainDecodedResources(
      [unchanged, next],
      new Map([unchanged!, stale!].map((resource) => [
        resource.identity, { ...resource, size: { width: 10, height: 20 } },
      ])),
    )
    expect([...retained.keys()]).toEqual([unchanged!.identity])
  })
})
