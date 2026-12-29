import { describe, expect, it } from 'vitest'
import {
  buildCanonicalSearchRequest,
  normalizeSearchQuery,
  normalizeSearchScopePath,
} from '../search'

describe('search api contract helpers', () => {
  it('normalizes source-token queries and canonicalizes root scope', () => {
    const request = buildCanonicalSearchRequest('  source:pixiv   artist:foo  ', '   ')
    expect(request).toEqual({
      q: 'source:pixiv artist:foo',
      path: '/',
    })
  })

  it('canonicalizes non-root scope paths and rejects blank queries', () => {
    expect(normalizeSearchScopePath('shots/subset')).toBe('/shots/subset')
    expect(buildCanonicalSearchRequest('   ', '/shots')).toBeNull()
  })

  it('normalizes repeated whitespace in token queries', () => {
    expect(normalizeSearchQuery('  source:foo    url:bar   ')).toBe('source:foo url:bar')
  })
})
