import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  parseInspectorStoredBool,
  readInspectorStoredBool,
  readInspectorStoredValue,
  writeInspectorStoredBool,
  writeInspectorStoredJson,
} from '../inspectorStorage'
import { MemoryStorage } from '../../../../lib/__tests__/fixtures'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('inspectorStorage', () => {
  it('rewrites malformed stored payloads through the shared loader', () => {
    const storage = new MemoryStorage()
    storage.setItem('lenslet.inspector.sections', '{"legacy":true}')
    vi.stubGlobal('window', { localStorage: storage })

    const result = readInspectorStoredValue(
      'lenslet.inspector.sections',
      () => ({
        value: ['compare', 'notes'],
        rewriteValue: '["compare","notes"]',
      }),
      [],
    )

    expect(result).toEqual(['compare', 'notes'])
    expect(storage.getItem('lenslet.inspector.sections')).toBe('["compare","notes"]')
  })

  it('handles boolean reads and writes without duplicating storage guards', () => {
    const storage = new MemoryStorage()
    storage.setItem('lenslet.inspector.metricsExpanded', 'true')
    vi.stubGlobal('window', { localStorage: storage })

    expect(parseInspectorStoredBool('0', true)).toBe(false)
    expect(parseInspectorStoredBool('invalid', true)).toBe(true)
    expect(readInspectorStoredBool('lenslet.inspector.metricsExpanded', false)).toBe(true)

    writeInspectorStoredBool('lenslet.inspector.metricsExpanded', false)
    expect(storage.getItem('lenslet.inspector.metricsExpanded')).toBe('0')

    writeInspectorStoredJson('lenslet.inspector.quickView.paths', ['a', 'b'])
    expect(storage.getItem('lenslet.inspector.quickView.paths')).toBe('["a","b"]')
  })
})
