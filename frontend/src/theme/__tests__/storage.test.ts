import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildWorkspaceThemeStorageKey,
  loadWorkspaceThemePreset,
  readStoredThemePreset,
  writeStoredThemePreset,
} from '../storage'
import { installThemeWindow } from './fixtures'

afterEach(() => vi.unstubAllGlobals())

describe('workspace theme storage keys', () => {
  it('uses hashed workspace key shape with no raw path leakage', () => {
    const key = buildWorkspaceThemeStorageKey('workspace:/private/datasets/demo', 'memory')
    expect(key).toMatch(/^lenslet\.v2\.theme\.[0-9a-f]{16}$/)
    expect(key).not.toContain('/private/datasets/demo')
  })

  it('is stable for same workspace and distinct across workspaces', () => {
    const keyA = buildWorkspaceThemeStorageKey('workspace-alpha', 'table')
    const keyARepeat = buildWorkspaceThemeStorageKey('workspace-alpha', 'table')
    const keyB = buildWorkspaceThemeStorageKey('workspace-beta', 'table')
    expect(keyA).toBe(keyARepeat)
    expect(keyA).not.toBe(keyB)
  })

  it('falls back to deterministic mode+location seed when workspace id is absent', () => {
    const keyA = buildWorkspaceThemeStorageKey(null, 'dataset', 'http://127.0.0.1:7070/gallery')
    const keyB = buildWorkspaceThemeStorageKey(undefined, 'dataset', 'http://127.0.0.1:7070/gallery')
    const keyC = buildWorkspaceThemeStorageKey(undefined, 'memory', 'http://127.0.0.1:7070/gallery')
    expect(keyA).toBe(keyB)
    expect(keyA).not.toBe(keyC)
  })
})

describe('workspace theme storage read/write', () => {
  it('stores and reads preset per workspace key', () => {
    installThemeWindow()

    writeStoredThemePreset('workspace-alpha', 'memory', 'teal')
    expect(readStoredThemePreset('workspace-alpha', 'memory')).toBe('teal')
    expect(loadWorkspaceThemePreset('workspace-alpha', 'memory')).toBe('teal')
  })

  it('defaults to default preset when no value is persisted', () => {
    installThemeWindow()
    expect(loadWorkspaceThemePreset('workspace-alpha', 'memory')).toBe('default')
  })
})
