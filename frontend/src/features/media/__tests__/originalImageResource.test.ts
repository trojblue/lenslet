import { describe, expect, it } from 'vitest'
import { directOriginalImageUrl, originalMediaAllowsDirect, originalMediaUnsupportedReason } from '../originalImageResource'
import { makeItem } from '../../../lib/__tests__/fixtures'
import type { OriginalMediaPolicy } from '../../../lib/types'

const directPolicy: OriginalMediaPolicy = {
  mode: 'browser_direct_preferred_with_proxy_fallback',
  source_kind: 'http',
  proxy_available: true,
  direct_allowed_reason: 'test',
  redacted_origin: 'https://cdn.example.test/[redacted]',
  warnings: [],
}

const photo = makeItem('/a.jpg', { width: 10, height: 10 })
const directPhoto = { ...photo, original_media: directPolicy }

describe('original image resource policy', () => {
  it('accepts only http and https original URLs for direct browser display', () => {
    const direct = (url: string) => directOriginalImageUrl({ ...directPhoto, url }, false)
    expect(direct('https://cdn.example.test/a')).toBe('https://cdn.example.test/a')
    expect(direct('http://cdn.example.test/a')).toBe('http://cdn.example.test/a')
    expect(direct('s3://bucket/a.jpg')).toBeNull()
    expect(direct('/file?path=%2Fa.jpg')).toBeNull()
  })

  it('compares decoded direct URLs in browser form without rewriting query parameters', () => {
    const url = 'https://CDN.example.test:443/été photo.jpg?token=x%2Fy+z'
    const source = { ...directPhoto, url }
    expect(directOriginalImageUrl(source, false)).toBe('https://cdn.example.test/%C3%A9t%C3%A9%20photo.jpg?token=x%2Fy+z')
  })

  it('explains missing files without displaying policy diagnostics', () => {
    const unsupported: OriginalMediaPolicy = {
      ...directPolicy,
      mode: 'unsupported',
      source_kind: 'unknown',
      direct_allowed_reason: 'no source',
    }
    const source = { ...photo, original_media: unsupported }
    expect(originalMediaUnsupportedReason(source)).toBe('No source file is linked to this image.')
  })

  it('uses direct HTTP originals by default and falls back when proxying is enabled', () => {
    const sourceItem = { ...directPhoto, source: 'https://cdn.example.test/a' }

    expect(directOriginalImageUrl(sourceItem, false)).toBe('https://cdn.example.test/a')
    expect(directOriginalImageUrl(sourceItem, true)).toBeNull()
  })

  it('requires backend policy before direct browser handoff', () => {
    const sourceItem = { ...photo, source: 'https://cdn.example.test/a' }

    expect(directOriginalImageUrl(sourceItem, false)).toBeNull()
    expect(originalMediaAllowsDirect({
      ...directPolicy,
      mode: 'backend_proxy_required',
    })).toBe(false)
  })

  it('prefers explicit URL over source when both are present', () => {
    const sourceItem = {
      ...directPhoto,
      url: 'https://cdn.example.test/display',
      source: 'https://origin.example.test/source',
    }

    expect(directOriginalImageUrl(sourceItem, false)).toBe('https://cdn.example.test/display')
  })

  it('falls back after a per-item direct display failure', () => {
    const sourceItem = { ...directPhoto, source: 'https://cdn.example.test/a' }

    expect(directOriginalImageUrl(sourceItem, false, new Set(['/a.jpg']))).toBeNull()
    expect(directOriginalImageUrl(sourceItem, false, (path) => path === '/a.jpg')).toBeNull()
  })
})
