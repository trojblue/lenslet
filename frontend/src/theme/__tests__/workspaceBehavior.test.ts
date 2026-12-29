import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyThemePreset } from '../runtime'
import { loadWorkspaceThemePreset, writeStoredThemePreset } from '../storage'
import { createThemeDocument, installThemeWindow } from './fixtures'

afterEach(() => vi.unstubAllGlobals())

describe('workspace theme selection behavior', () => {
  it('persists and applies distinct themes across workspaces with distinct favicons', () => {
    installThemeWindow()

    writeStoredThemePreset('workspace-a', 'memory', 'teal')
    writeStoredThemePreset('workspace-b', 'memory', 'charcoal')

    const aDoc = createThemeDocument()
    const bDoc = createThemeDocument()

    const themeA = loadWorkspaceThemePreset('workspace-a', 'memory')
    const themeB = loadWorkspaceThemePreset('workspace-b', 'memory')

    applyThemePreset(themeA, aDoc.doc)
    applyThemePreset(themeB, bDoc.doc)

    expect(themeA).toBe('teal')
    expect(themeB).toBe('charcoal')
    expect(aDoc.root.getAttribute('data-lenslet-theme')).toBe('teal')
    expect(bDoc.root.getAttribute('data-lenslet-theme')).toBe('charcoal')
    expect(aDoc.links[0].getAttribute('href')).not.toEqual(bDoc.links[0].getAttribute('href'))
  })

  it('keeps default theme behavior when workspace has no persisted selection', () => {
    installThemeWindow()

    const doc = createThemeDocument()
    const themeId = loadWorkspaceThemePreset('workspace-fresh', 'dataset')
    applyThemePreset(themeId, doc.doc)

    expect(themeId).toBe('default')
    expect(doc.root.getAttribute('data-lenslet-theme')).toBe('default')
    expect(doc.root.style.getPropertyValue('--accent')).toBe('#3b82f6')
  })
})
