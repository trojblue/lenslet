import { describe, expect, it } from 'vitest'
import { resolveGridActionPaths } from '../useAppActions'
import {
  partialSelectionMessage,
  resolveAppKeyboardShortcut,
  type AppKeyboardShortcutContext,
  type AppKeyboardShortcutEvent,
} from '../useAppKeyboardShortcuts'

function shortcutEvent(overrides: Partial<AppKeyboardShortcutEvent> = {}): AppKeyboardShortcutEvent {
  return {
    key: 'x',
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    targetIsInput: false,
    targetIsKeyboardControl: false,
    galleryControl: null,
    activeModalOpen: false,
    ...overrides,
  }
}

function shortcutContext(overrides: Partial<AppKeyboardShortcutContext> = {}): AppKeyboardShortcutContext {
  return {
    viewerOpen: false,
    compareOpen: false,
    temporaryPanelOpen: false,
    selectedCount: 0,
    mobileSelectMode: false,
    leftOpen: true,
    rightOpen: true,
    searchAvailable: true,
    ...overrides,
  }
}

describe('app keyboard shortcut policy', () => {
  it('dismisses a temporary panel before the selection or viewer, even after focus leaves the panel', () => {
    const panel = shortcutContext({ temporaryPanelOpen: true, selectedCount: 2 })
    for (const viewerOpen of [false, true]) {
      const context = { ...panel, viewerOpen }
      for (const targetIsKeyboardControl of [false, true]) {
        expect(resolveAppKeyboardShortcut(
          shortcutEvent({ key: 'Escape', targetIsKeyboardControl }), context,
        )).toEqual({ kind: 'closeTemporaryPanel' })
      }
      expect(resolveAppKeyboardShortcut(
        shortcutEvent({ key: 'Escape', activeModalOpen: true }), context,
      )).toEqual({ kind: 'none' })
    }
    for (const key of ['Backspace', 'Delete', '/', '4']) {
      expect(resolveAppKeyboardShortcut(shortcutEvent({ key }), panel)).toEqual({ kind: 'none' })
    }
  })

  it('rates a selection even when the Inspector is closed and leaves Viewer to own its decoded target', () => {
    const state = shortcutContext({ selectedCount: 2, rightOpen: false })
    const rate = shortcutEvent({ key: '4' })
    expect(resolveAppKeyboardShortcut(rate, state)).toEqual({ kind: 'rate', value: 4 })
    expect(resolveAppKeyboardShortcut(shortcutEvent({ key: '0' }), state)).toEqual({ kind: 'rate', value: null })
    for (const event of [
      { key: '6' }, { altKey: true }, { ctrlKey: true }, { metaKey: true },
      { activeModalOpen: true }, { targetIsKeyboardControl: true },
    ]) {
      expect(resolveAppKeyboardShortcut({ ...rate, ...event }, state)).toEqual({ kind: 'none' })
    }
    for (const context of [{ selectedCount: 0 }, { viewerOpen: true }, { compareOpen: true }]) {
      expect(resolveAppKeyboardShortcut(rate, { ...state, ...context })).toEqual({ kind: 'none' })
    }
  })

  it('lets modal surfaces own global shortcuts', () => {
    expect(resolveAppKeyboardShortcut(
      shortcutEvent({ key: 'a', ctrlKey: true }),
      shortcutContext({ viewerOpen: true }),
    )).toEqual({ kind: 'none' })

    expect(resolveAppKeyboardShortcut(
      shortcutEvent({ key: 'Backspace' }),
      shortcutContext({ compareOpen: true }),
    )).toEqual({ kind: 'none' })

    expect(resolveAppKeyboardShortcut(
      shortcutEvent({ key: '/', activeModalOpen: true }),
      shortcutContext(),
    )).toEqual({ kind: 'none' })
  })

  it.each([false, true])('routes panel shortcuts before generic control suppression (viewer %s)', (viewerOpen) => {
    const context = shortcutContext({ viewerOpen, leftOpen: true, rightOpen: true })
    expect(resolveAppKeyboardShortcut(
      shortcutEvent({ key: 'b', ctrlKey: true, targetIsKeyboardControl: true }),
      context,
    )).toEqual({
      kind: 'toggleSidebars',
      leftOpen: false,
      rightOpen: true,
    })

    expect(resolveAppKeyboardShortcut(
      shortcutEvent({ key: 'b', metaKey: true, altKey: true }),
      context,
    )).toEqual({
      kind: 'toggleSidebars',
      leftOpen: true,
      rightOpen: false,
    })

    const key = shortcutEvent({ key: 'b', ctrlKey: true, altKey: true })
    expect(resolveAppKeyboardShortcut({ ...key, targetIsInput: true }, context)).toEqual({ kind: 'none' })
    expect(resolveAppKeyboardShortcut({ ...key, activeModalOpen: true }, context)).toEqual({ kind: 'none' })
    expect(resolveAppKeyboardShortcut(key, { ...context, compareOpen: true })).toEqual({ kind: 'none' })
  })

  it('leaves platform-Shift-B to the browser', () => {
    expect(resolveAppKeyboardShortcut(
      shortcutEvent({ key: 'B', ctrlKey: true, shiftKey: true }),
      shortcutContext({ leftOpen: true, rightOpen: true }),
    )).toEqual({ kind: 'none' })

    expect(resolveAppKeyboardShortcut(
      shortcutEvent({ key: 'B', metaKey: true, shiftKey: true }),
      shortcutContext({ leftOpen: true, rightOpen: true }),
    )).toEqual({ kind: 'none' })
  })

  it('keeps text input shortcuts with the focused input', () => {
    expect(resolveAppKeyboardShortcut(
      shortcutEvent({
        key: 'a',
        ctrlKey: true,
        targetIsInput: true,
        targetIsKeyboardControl: true,
      }),
      shortcutContext(),
    )).toEqual({ kind: 'none' })

    expect(resolveAppKeyboardShortcut(
      shortcutEvent({ key: 'b', ctrlKey: true, targetIsInput: true }),
      shortcutContext(),
    )).toEqual({ kind: 'none' })
  })

  it('reserves unmodified platform-A for the gallery when no control owns focus', () => {
    expect(resolveAppKeyboardShortcut(
      shortcutEvent({ key: 'A', metaKey: true }), shortcutContext(),
    )).toEqual({ kind: 'selectAll' })
    for (const extra of [{ altKey: true }, { shiftKey: true }, { targetIsKeyboardControl: true }]) {
      expect(resolveAppKeyboardShortcut(
        shortcutEvent({ key: 'a', ctrlKey: true, ...extra }), shortcutContext(),
      )).toEqual({ kind: 'none' })
    }
  })

  it('lets users select again without leaving the focused paging button', () => {
    const page = { targetIsKeyboardControl: true, galleryControl: 'paging' as const }
    const context = shortcutContext({ selectedCount: 1000 })
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
      expect(resolveAppKeyboardShortcut(shortcutEvent({ ...page, ...modifier, key: 'a' }), context))
        .toEqual({ kind: 'selectAll' })
    }
    for (const key of ['4', 'Escape', 'Delete']) {
      expect(resolveAppKeyboardShortcut(shortcutEvent({ ...page, key }), context)).toEqual({ kind: 'none' })
    }
  })

  it('lets the pressed Select toggle select all, clear, then exit without enabling edits', () => {
    const toggle = shortcutEvent({ targetIsKeyboardControl: true, galleryControl: 'select' })
    const selecting = shortcutContext({ mobileSelectMode: true })
    const selected = { ...selecting, selectedCount: 19 }
    const escape = { ...toggle, key: 'Escape' }
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
      const all = { ...toggle, ...modifier, key: 'a' }
      expect(resolveAppKeyboardShortcut(all, selecting)).toEqual({ kind: 'selectAll' })
      for (const state of [
        { mobileSelectMode: false }, { temporaryPanelOpen: true }, { viewerOpen: true }, { compareOpen: true },
      ]) {
        expect(resolveAppKeyboardShortcut(all, { ...selecting, ...state })).toEqual({ kind: 'none' })
      }
      for (const other of [
        { galleryControl: null }, { targetIsInput: true }, { activeModalOpen: true }, { altKey: true }, { shiftKey: true },
      ]) {
        expect(resolveAppKeyboardShortcut({ ...all, ...other }, selecting)).toEqual({ kind: 'none' })
      }
    }
    expect(resolveAppKeyboardShortcut(escape, selected)).toEqual({ kind: 'clearSelection' })
    expect(resolveAppKeyboardShortcut(escape, selecting)).toEqual({ kind: 'exitMobileSelectMode' })
    expect(resolveAppKeyboardShortcut(escape, { ...selected, mobileSelectMode: false })).toEqual({ kind: 'none' })
    for (const key of ['4', '/', 'Backspace', 'Delete']) {
      expect(resolveAppKeyboardShortcut({ ...toggle, key }, selected)).toEqual({ kind: 'none' })
    }
  })

  it('maps selection and folder navigation shortcuts by current state', () => {
    expect(resolveAppKeyboardShortcut(
      shortcutEvent({ key: 'a', ctrlKey: true }),
      shortcutContext(),
    )).toEqual({ kind: 'selectAll' })

    expect(resolveAppKeyboardShortcut(
      shortcutEvent({ key: 'Backspace' }),
      shortcutContext(),
    )).toEqual({ kind: 'openParentFolder' })

    expect(resolveAppKeyboardShortcut(
      shortcutEvent({ key: 'Escape' }),
      shortcutContext({ selectedCount: 2, mobileSelectMode: true }),
    )).toEqual({ kind: 'clearSelection' })

    expect(resolveAppKeyboardShortcut(
      shortcutEvent({ key: 'Escape' }),
      shortcutContext({ mobileSelectMode: true }),
    )).toEqual({ kind: 'exitMobileSelectMode' })
  })

  it('focuses the available search field unless another control or shortcut owns slash', () => {
    const event = shortcutEvent({ key: '/' })
    const context = shortcutContext({ selectedCount: 9 })
    expect(resolveAppKeyboardShortcut(event, context)).toEqual({ kind: 'focusSearch' })
    for (const extra of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }, { targetIsKeyboardControl: true }]) {
      expect(resolveAppKeyboardShortcut({ ...event, ...extra }, context)).toEqual({ kind: 'none' })
    }
    for (const extra of [{ searchAvailable: false }, { viewerOpen: true }, { compareOpen: true }]) {
      expect(resolveAppKeyboardShortcut(event, { ...context, ...extra })).toEqual({ kind: 'none' })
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
