import { describe, expect, it } from 'vitest'
import {
  buildSidecarDraft,
  buildDirtySidecarDraftPatch,
  bulkDraftBaselines,
  editsForReview,
  hasSemanticNotesChange,
  hasSemanticTagsChange,
  mergeAuthoritativeSidecarDraft,
  parseSidecarTags,
  pastedTagList,
  sharedAnnotations,
  sharedTagChanges,
} from '../sidecarDraftGuards'

describe('inspector sidecar draft guards', () => {
  it('advances a settled batch per photo without adopting competing edits or a different path', () => {
    const original = ['a', 'b', 'c', 'd'].map((path, index) => ({
      path, version: index + 1, notes: 'Clouds', tags: ['sky'],
    }))
    const current = [
      { ...original[0], version: 2 },
      { ...original[1], version: 3, notes: 'Rain' },
      { ...original[2], version: 4, tags: ['storm'] },
      { ...original[3], path: 'e', version: 5 },
    ]
    expect(bulkDraftBaselines(original, current, { notes: true, tags: false }))
      .toEqual([current[0], original[1], current[2], original[3]])
    expect(bulkDraftBaselines(original, current, { notes: false, tags: true }))
      .toEqual([current[0], current[1], original[2], original[3]])
  })

  it('keeps a different failed note out of a group tag retry or discard', () => {
    const tags = { add: ['lake'], remove: [] }
    const review = editsForReview([
      ['one', { failed: true, fields: { tags } }],
      ['two', { failed: true, fields: { notes: 'Different' } }],
      ['three', { failed: true, fields: { tags } }],
    ])
    expect(review.map(([path]) => path)).toEqual(['one', 'three'])
  })

  it('builds local drafts from sidecar values with safe empty defaults', () => {
    expect(buildSidecarDraft(undefined)).toEqual({ notes: '', tags: '' })
    expect(buildSidecarDraft({ notes: 'hello', tags: ['a', 'b'] })).toEqual({
      notes: 'hello',
      tags: 'a, b',
    })
  })

  it('parses comma-separated tags into trimmed non-empty values', () => {
    expect(parseSidecarTags('tag1, tag2 ,, , tag3')).toEqual(['tag1', 'tag2', 'tag3'])
    expect(parseSidecarTags('soft light\twinter\r\nlake\nfog')).toEqual(['soft light', 'winter', 'lake', 'fog'])
  })

  it('keeps pasted spreadsheet cells separate from adjacent tags', () => {
    const paste = (start: number, end: number) => {
      const value = 'city, walk'
      const inserted = pastedTagList('blue hour\tfog\nblue hour', value, start, end)
      return value.slice(0, start) + inserted + value.slice(end)
    }
    expect(paste(10, 10)).toBe('city, walk, blue hour, fog')
    expect(paste(0, 0)).toBe('blue hour, fog, city, walk')
    expect(paste(4, 4)).toBe('city, blue hour, fog, walk')
    expect(paste(5, 5)).toBe('city, blue hour, fog, walk')
    expect(paste(6, 10)).toBe('city, blue hour, fog')
    expect(paste(0, 10)).toBe('blue hour, fog')
  })

  it('shows shared values without conflating mixed notes with empty notes', () => {
    const first = { notes: 'Daylight', tags: ['summer', 'city', 'travel'] }
    const second = { notes: 'Night', tags: ['travel', 'city', 'winter'] }
    const shared = sharedAnnotations([first, second])
    expect(shared).toEqual({ notes: '', tags: 'city, travel', mixedNotes: true, mixedTags: true })
    expect(sharedTagChanges(shared.tags, ['city', 'haze'])).toEqual({ add: ['haze'], remove: ['travel'] })
    expect(sharedTagChanges(shared.tags, [])).toEqual({ add: [], remove: ['city', 'travel'] })
    expect(sharedAnnotations([first, first])).toEqual({
      notes: 'Daylight', tags: 'summer, city, travel', mixedNotes: false, mixedTags: false,
    })
  })

  it('treats notes as changed only when text differs exactly', () => {
    expect(hasSemanticNotesChange('notes', 'notes')).toBe(false)
    expect(hasSemanticNotesChange('notes', 'notes!')).toBe(true)
  })

  it('ignores whitespace-only formatting differences in tag text', () => {
    expect(hasSemanticTagsChange('a,b,c', 'a, b, c')).toBe(false)
    expect(hasSemanticTagsChange('a, b, c', 'a, b, c')).toBe(false)
  })

  it('detects real semantic tag changes', () => {
    expect(hasSemanticTagsChange('a, b', 'a, b, c')).toBe(true)
    expect(hasSemanticTagsChange('a, b', 'b, a')).toBe(true)
    expect(hasSemanticTagsChange('a, b, b', 'a, b')).toBe(true)
  })

  it('accepts authoritative clean fields while retaining dirty drafts', () => {
    expect(
      mergeAuthoritativeSidecarDraft(
        { notes: 'local notes', tags: 'local-tag' },
        { notes: 'remote notes', tags: 'remote-tag' },
        { notes: true, tags: false },
      ),
    ).toEqual({ notes: 'local notes', tags: 'remote-tag' })
    expect(
      mergeAuthoritativeSidecarDraft(
        { notes: 'local notes', tags: 'local-tag' },
        { notes: 'remote notes', tags: 'remote-tag' },
        { notes: false, tags: true },
      ),
    ).toEqual({ notes: 'remote notes', tags: 'local-tag' })
  })

  it('builds a minimal patch for dirty fields owned by a superseded selection', () => {
    expect(
      buildDirtySidecarDraftPatch(
        { notes: 'draft A', tags: 'a, b' },
        { notes: 'settled A', tags: 'a' },
        { notes: true, tags: true },
      ),
    ).toEqual({ notes: 'draft A', tags: ['a', 'b'] })
    expect(
      buildDirtySidecarDraftPatch(
        { notes: 'settled A', tags: 'a' },
        { notes: 'settled A', tags: 'a' },
        { notes: true, tags: true },
      ),
    ).toEqual({})
  })
})
