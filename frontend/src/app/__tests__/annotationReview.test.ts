import { describe, expect, it } from 'vitest'
import type { PendingSidecarEdit } from '../../api/items'
import { annotationReview } from '../model/annotationReview'

const recovered: PendingSidecarEdit = { fields: { notes: 'Inspect edges' }, failed: true, recovered: true }
const same: [string, PendingSidecarEdit][] = ['a', 'b', 'c'].map(path => [path, recovered])
const loaded = new Map([['a', 1], ['c', 0]])

describe('annotation review scope', () => {
  it('selects only loaded matching edits from the first recovered path', () => {
    expect(annotationReview('a', same, [], loaded)).toMatchObject({
      message: '3 recovered edits', picks: ['a', 'c'], label: 'Review 2', detail: 'of 3 images',
    })
    expect(annotationReview('a', same, [], new Map([['b', 0], ['c', 1]]))).toMatchObject({
      picks: undefined, label: 'Review one',
    })
  })

  it('never expands a manual selection or a later notice to other recovered images', () => {
    for (const selection of [['a'], ['c', 'a'], ['a', 'b', 'c']]) {
      const scope = annotationReview('a', same, selection, null)
      expect(scope.picks).toBeUndefined()
      expect(scope.label).toBe(['Review one', 'Review 2', 'Review all'][selection.length - 1])
    }
    expect(annotationReview('b', same, [], loaded)).toMatchObject({ label: 'Review one', picks: undefined })
  })

  it('keeps conflicts, different drafts, and live failures separate', () => {
    const conflict = { ...recovered, conflict: {
      v: 1 as const, notes: 'Peer', tags: [], version: 2, updated_at: '', updated_by: '',
    } }
    const live = { fields: recovered.fields, failed: true }
    for (const other of [conflict, live, { ...recovered, fields: { notes: 'Done' } }]) {
      const mixed: typeof same = [['a', recovered], ['c', other]]
      expect(annotationReview('a', mixed, [], loaded)).toMatchObject({ label: 'Review one', picks: undefined })
      expect(annotationReview('a', mixed, ['a', 'c'], null).label).toBe('Review one')
    }
    for (const edit of [conflict, live]) {
      expect(annotationReview('a', [['a', edit], ['c', edit]], [], loaded).label).toBe('Review one')
    }
  })
})
