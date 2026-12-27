import { describe, expect, it } from 'vitest'
import { readSimilarityLocation, readSimilarityRoute, withSimilarityRoute } from '../similarity'

const route = {
  folder: '/Run 2', path: '/Run 10/été #&+%20.jpg', embedding: 'vision/v2', limit: 12, minimum: 0.5,
}

describe('similar image links', () => {
  it('round-trips literal logical IDs independently of the result folder and current filters', () => {
    const filters = '?tool=metrics&sort=builtin%3Aname%3Aasc'
    const search = withSimilarityRoute(filters, route)
    expect(readSimilarityRoute(search)).toEqual(route)
    expect(withSimilarityRoute(search, null)).toBe(filters)
    expect(readSimilarityLocation(filters)).toBeNull()
    const root = { ...route, folder: '/', minimum: null, limit: 1000 }
    expect(readSimilarityRoute(withSimilarityRoute(search, root))).toEqual(root)
  })

  it('never serializes vectors, source data or signed locations', () => {
    const extra = { ...route, vector_b64: 'raw', source: 'file:///home/private' }
    const publicFields = JSON.parse(new URLSearchParams(withSimilarityRoute('', extra)).get('similar')!)
    expect(publicFields).toEqual({ ...route, folder: route.folder.slice(1), path: route.path.slice(1) })
    expect(readSimilarityLocation('?similar=private')).toBe('private')
    expect(readSimilarityRoute('?similar=private')).toBeNull()
    for (const path of [
      '/tmp/photo.jpg', '/Users/one/photo.jpg', '/s3://bucket/photo.jpg', '/x?token=hidden',
      '/100% photo.jpg%3FX-Amz-Signature%3Dsecret', '/a/photo.jpg?sig=secret',
    ]) expect(withSimilarityRoute('', { ...route, path })).toBe('?similar=private')
    expect(withSimilarityRoute('', { ...route, embedding: 'https://host/secret' })).toBe('?similar=private')
  })

  it('does not turn an incomplete, ambiguous or unbounded search into a gallery request', () => {
    const search = withSimilarityRoute('', route)
    const valid = JSON.parse(new URLSearchParams(search).get('similar')!)
    for (const replacement of [
      { limit: 1001 }, { limit: 1.2 }, { limit: 0 }, { minimum: '1' }, { minimum: undefined },
      { path: '../image.jpg' }, { path: '' }, { folder: '/folder' }, { embedding: '' }, { vector_b64: 'a' },
    ]) {
      const params = new URLSearchParams({ similar: JSON.stringify({ ...valid, ...replacement }) })
      expect(readSimilarityLocation(params.toString())).toBe('invalid')
    }
    expect(readSimilarityLocation('?similar=%7B')).toBe('invalid')
    expect(readSimilarityLocation(search + '&similar=private')).toBe('invalid')
  })
})
