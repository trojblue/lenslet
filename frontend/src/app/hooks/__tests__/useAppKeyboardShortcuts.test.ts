import { describe, expect, it } from 'vitest'
import { resolveGridActionPaths } from '../useAppActions'
import {
  partialSelectionMessage,
  resolveAppKeyboardShortcut,
  type AppKeyboardShortcutContext,
  type AppKeyboardShortcutEvent,
} from '../useAppKeyboardShortcuts'

function shortcut(
  event: Partial<AppKeyboardShortcutEvent> & { key: string },
  context: Partial<AppKeyboardShortcutContext> = {},
) {
  return resolveAppKeyboardShortcut({
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    targetIsInput: false,
    targetIsKeyboardControl: false,
    galleryControl: null,
    activeModalOpen: false,
    ...event,
  }, {
    viewerOpen: false,
    compareOpen: false,
    temporaryPanelOpen: false,
    selectedCount: 0,
    mobileSelectMode: false,
    leftOpen: true,
    rightOpen: true,
    searchAvailable: true,
    ...context,
  })
}

describe('app keyboard shortcut policy', () => {
  it('dismisses a temporary panel before the selection or viewer, even after focus leaves the panel', () => {
    const panel = { temporaryPanelOpen: true, selectedCount: 2 }
    for (const viewerOpen of [false, true]) {
      const context = { ...panel, viewerOpen }
      for (const targetIsKeyboardControl of [false, true]) {
        expect(shortcut({ key: 'Escape', targetIsKeyboardControl }, context)).toEqual({ kind: 'closeTemporaryPanel' })
      }
      expect(shortcut({ key: 'Escape', activeModalOpen: true }, context)).toEqual({ kind: 'none' })
    }
    for (const key of ['Backspace', 'Delete', '/', '4']) {
      expect(shortcut({ key }, panel)).toEqual({ kind: 'none' })
    }
  })

  it('rates a selection even when the Inspector is closed and leaves Viewer to own its decoded target', () => {
    const state = { selectedCount: 2, rightOpen: false }
    const rate = { key: '4' }
    expect(shortcut(rate, state)).toEqual({ kind: 'rate', value: 4 })
    expect(shortcut({ key: '0' }, state)).toEqual({ kind: 'rate', value: null })
    for (const event of [
      { key: '6' }, { altKey: true }, { ctrlKey: true }, { metaKey: true },
      { activeModalOpen: true }, { targetIsKeyboardControl: true },
    ]) {
      expect(shortcut({ ...rate, ...event }, state)).toEqual({ kind: 'none' })
    }
    for (const context of [{ selectedCount: 0 }, { viewerOpen: true }, { compareOpen: true }]) {
      expect(shortcut(rate, { ...state, ...context })).toEqual({ kind: 'none' })
    }
  })

  it('lets modal surfaces own global shortcuts', () => {
    expect(shortcut({ key: 'a', ctrlKey: true }, { viewerOpen: true })).toEqual({ kind: 'none' })
    expect(shortcut({ key: 'Backspace' }, { compareOpen: true })).toEqual({ kind: 'none' })
    expect(shortcut({ key: '/', activeModalOpen: true })).toEqual({ kind: 'none' })
  })

  it.each([false, true])('routes panel shortcuts before generic control suppression (viewer %s)', viewerOpen => {
    const context = { viewerOpen }
    expect(shortcut({ key: 'b', ctrlKey: true, targetIsKeyboardControl: true }, context)).toEqual({
      kind: 'toggleSidebars', leftOpen: false, rightOpen: true,
    })
    expect(shortcut({ key: 'b', metaKey: true, altKey: true }, context)).toEqual({
      kind: 'toggleSidebars', leftOpen: true, rightOpen: false,
    })

    const key = { key: 'b', ctrlKey: true, altKey: true }
    expect(shortcut({ ...key, targetIsInput: true }, context)).toEqual({ kind: 'none' })
    expect(shortcut({ ...key, activeModalOpen: true }, context)).toEqual({ kind: 'none' })
    expect(shortcut(key, { ...context, compareOpen: true })).toEqual({ kind: 'none' })
  })

  it('leaves platform-Shift-B to the browser', () => {
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
      expect(shortcut({ key: 'B', shiftKey: true, ...modifier })).toEqual({ kind: 'none' })
    }
  })

  it('keeps text input shortcuts with the focused input', () => {
    const input = { ctrlKey: true, targetIsInput: true }
    expect(shortcut({ key: 'a', ...input, targetIsKeyboardControl: true })).toEqual({ kind: 'none' })
    expect(shortcut({ key: 'b', ...input })).toEqual({ kind: 'none' })
  })

  it('reserves unmodified platform-A for the gallery when no control owns focus', () => {
    expect(shortcut({ key: 'A', metaKey: true })).toEqual({ kind: 'selectAll' })
    for (const extra of [{ altKey: true }, { shiftKey: true }, { targetIsKeyboardControl: true }]) {
      expect(shortcut({ key: 'a', ctrlKey: true, ...extra })).toEqual({ kind: 'none' })
    }
  })

  it('lets users select again without leaving the focused paging button', () => {
    const page = { targetIsKeyboardControl: true, galleryControl: 'paging' as const }
    const context = { selectedCount: 1000 }
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
      expect(shortcut({ ...page, ...modifier, key: 'a' }, context))
        .toEqual({ kind: 'selectAll' })
    }
    for (const key of ['4', 'Escape', 'Delete']) {
      expect(shortcut({ ...page, key }, context)).toEqual({ kind: 'none' })
    }
  })

  it('lets the pressed Select toggle select all, clear, then exit without enabling edits', () => {
    const toggle = { targetIsKeyboardControl: true, galleryControl: 'select' as const }
    const selecting = { mobileSelectMode: true }
    const selected = { ...selecting, selectedCount: 19 }
    const escape = { ...toggle, key: 'Escape' }
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
      const all = { ...toggle, ...modifier, key: 'a' }
      expect(shortcut(all, selecting)).toEqual({ kind: 'selectAll' })
      for (const state of [
        { mobileSelectMode: false }, { temporaryPanelOpen: true }, { viewerOpen: true }, { compareOpen: true },
      ]) {
        expect(shortcut(all, { ...selecting, ...state })).toEqual({ kind: 'none' })
      }
      for (const other of [
        { galleryControl: null }, { targetIsInput: true }, { activeModalOpen: true }, { altKey: true }, { shiftKey: true },
      ]) {
        expect(shortcut({ ...all, ...other }, selecting)).toEqual({ kind: 'none' })
      }
    }
    expect(shortcut(escape, selected)).toEqual({ kind: 'clearSelection' })
    expect(shortcut(escape, selecting)).toEqual({ kind: 'exitMobileSelectMode' })
    expect(shortcut(escape, { ...selected, mobileSelectMode: false })).toEqual({ kind: 'none' })
    for (const key of ['4', '/', 'Backspace', 'Delete']) {
      expect(shortcut({ ...toggle, key }, selected)).toEqual({ kind: 'none' })
    }
  })

  it('maps selection and folder navigation shortcuts by current state', () => {
    const selecting = { mobileSelectMode: true }
    expect(shortcut({ key: 'a', ctrlKey: true })).toEqual({ kind: 'selectAll' })
    expect(shortcut({ key: 'Backspace' })).toEqual({ kind: 'openParentFolder' })
    expect(shortcut({ key: 'Escape' }, { ...selecting, selectedCount: 2 })).toEqual({ kind: 'clearSelection' })
    expect(shortcut({ key: 'Escape' }, selecting)).toEqual({ kind: 'exitMobileSelectMode' })
  })

  it('focuses the available search field unless another control or shortcut owns slash', () => {
    const event = { key: '/' }
    const context = { selectedCount: 9 }
    expect(shortcut(event, context)).toEqual({ kind: 'focusSearch' })
    for (const extra of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }, { targetIsKeyboardControl: true }]) {
      expect(shortcut({ ...event, ...extra }, context)).toEqual({ kind: 'none' })
    }
    for (const extra of [{ searchAvailable: false }, { viewerOpen: true }, { compareOpen: true }]) {
      expect(shortcut(event, { ...context, ...extra })).toEqual({ kind: 'none' })
    }
  })
})

describe('selecting loaded images', () => {
  const selection = ['/a.jpg', '/b.jpg']
  const gallery = { membershipPaths: selection, filteredCount: 3, scopeTotal: 10, retained: false }
  const state = { gallery, selectedPaths: selection, hasMore: true, loadingMore: false }

  it('reports matching totals and keeps the instruction accurate while paging', () => {
    expect(partialSelectionMessage(selection, state)).toBe(
      'Selected 2 of 3 matches. Scroll to load more, then select again.',
    )
    expect(partialSelectionMessage(selection, { ...state, loadingMore: true })).toBe(
      'Selected 2 of 3 matches. Select again after loading.',
    )
    expect(partialSelectionMessage(selection, {
      ...state, hasMore: false, gallery: { ...gallery, membershipPaths: [...selection, '/c.jpg'] },
    })).toBe('Selected 2 of 3 matches. Select again for 1 more.')
    expect(partialSelectionMessage(selection, {
      ...state, gallery: { ...gallery, scopeTotal: 3 },
    })).toContain('Selected 2 of 3 items.')
  })

  it('keeps the same notice through a tool change that only reloads columns', () => {
    const message = partialSelectionMessage(selection, state)
    expect(partialSelectionMessage(selection, {
      ...state, hasMore: false, gallery: { ...gallery, retained: true },
    })).toBe(message)
    expect(partialSelectionMessage(selection, {
      ...state, gallery: { ...gallery, membershipPaths: [...selection] },
    })).toBe(message)
  })

  it('includes earlier pages and preserves the selected block after prepending images', () => {
    const earlierImages = { offset: 1, loadingPrevious: false }
    const lastPage = { ...state, earlierImages, hasMore: false }
    expect(partialSelectionMessage(selection, lastPage)).toBe(
      'Selected 2 of 3 matches. Load more, then select again.',
    )
    expect(partialSelectionMessage(selection, {
      ...lastPage, earlierImages: { ...earlierImages, loadingPrevious: true },
    })).toContain('Select again after loading.')
    expect(partialSelectionMessage(selection, {
      ...state, hasMore: false, gallery: { ...gallery, membershipPaths: ['/c.jpg', ...selection] },
    })).toContain('Select again for 1 more.')
  })

  it('preserves the scope of a selection when opening its context menu', () => {
    const selectedPaths = resolveGridActionPaths(selection, '/b.jpg')
    expect(partialSelectionMessage(selection, { ...state, selectedPaths })).toBe(partialSelectionMessage(selection, state))
    expect(resolveGridActionPaths(selection, '/c.jpg')).toEqual(['/c.jpg'])
    expect(resolveGridActionPaths([...selection, '', '/a.jpg'], '/a.jpg')).toEqual(selection)
  })

  it('never carries a message to reordered results, another selection, or an unresolved or complete gallery', () => {
    expect(partialSelectionMessage(null, state)).toBeNull()
    expect(partialSelectionMessage(selection, { ...state, selectedPaths: ['/c.jpg', '/d.jpg'] })).toBeNull()
    expect(partialSelectionMessage(selection, { ...state, hasMore: false })).toBeNull()
    for (const change of [{ membershipPaths: ['/c.jpg', '/a.jpg'] }, { filteredCount: null }, { filteredCount: 2 }]) {
      expect(partialSelectionMessage(selection, { ...state, gallery: { ...gallery, ...change } })).toBeNull()
    }
  })
})
