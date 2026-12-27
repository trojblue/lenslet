import { describe, expect, it } from 'vitest'
import { joinPath, sanitizePath } from '../paths'

describe('path utilities', () => {
  it('normalizes safe gallery paths', () => {
    expect(sanitizePath('gallery//cats/')).toBe('/gallery/cats')
    expect(sanitizePath('/gallery/@owner/item.png')).toBe('/gallery/@owner/item.png')
  })

  it('preserves literal gallery names without interpreting percent escapes', () => {
    for (const path of ['/3 高/アニメ/한글/画面.webp', '/A # B/100% natural.jpg', '/A %23 B/100%20natural.jpg']) {
      expect(sanitizePath(path)).toBe(path)
    }
  })

  it('rejects unsafe segments, source locations and control characters', () => {
    for (const path of [
      '/gallery/line\nbreak', '/a/./b', '../b', '/a/..', '/a/..\\b', '/a/\0b',
      '/a/\u202eb', 'https://example.invalid/image.jpg', 'C:/photos/image.jpg', '///C:/private.jpg',
      '/a/\uD800', '/'.padEnd(4097, 'a'),
    ]) {
      expect(sanitizePath(path)).toBe('/')
    }
  })

  it('joins path segments with one leading slash', () => {
    expect(joinPath('/', 'cats')).toBe('/cats')
    expect(joinPath('/gallery/', '/cats')).toBe('/gallery/cats')
  })
})
