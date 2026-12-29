import { describe, expect, it } from 'vitest'
import { FetchError } from '../../../lib/fetcher'
import type { DerivedMetricSpec, SavedView, ViewState } from '../../../lib/types'
import {
  buildSmartFolderExport,
  createSavedViewDraft,
  isSmartFolderNoWriteSaveError,
  normalizeSavedView,
  shouldClearActiveSavedView,
  smartFolderSharing,
} from '../smartFolders'

function makeViewState(overrides: Partial<ViewState> = {}): ViewState {
  return {
    filters: { and: [] },
    sort: { kind: 'builtin', key: 'added', dir: 'desc' },
    ...overrides,
  }
}

function makeSavedView(overrides: Partial<SavedView> = {}): SavedView {
  return {
    id: 'recent-cats',
    name: 'Recent cats',
    pool: { kind: 'folder', path: '/cats' },
    view: makeViewState(),
    ...overrides,
  }
}

function makeDerivedSpec(overrides: Partial<DerivedMetricSpec> = {}): DerivedMetricSpec {
  return {
    version: 1,
    id: 'rubric_1',
    name: 'Rubric score',
    intercept: 0,
    numericTerms: [{ key: 'q1', weight: 1, missing: 'invalid', zNormalize: false }],
    categoricalTerms: [],
    ...overrides,
  }
}

describe('smart folder persistence helpers', () => {
  it('saves and exports the full order and detects a change only to a tie-breaker', () => {
    const view = makeViewState({
      sort: { kind: 'metric', key: 'alignment', dir: 'desc', thenBy: [
        { kind: 'metric', key: 'quality', dir: 'desc' },
        { kind: 'builtin', key: 'rating', dir: 'asc' },
        { kind: 'metric', key: '@derived/rubric_1', dir: 'desc' },
      ] },
      derivedMetric: makeDerivedSpec(),
    })
    const draft = createSavedViewDraft('Keepers', [], '/cats', view, 'night')
    const exported = JSON.parse(buildSmartFolderExport(draft).json).views[0]
    expect(normalizeSavedView(exported.view)).toEqual(view)
    const stale = () => shouldClearActiveSavedView(draft.id, [draft], '/cats', view, 'night')
    expect(stale()).toBe(false)
    view.sort.thenBy![1].dir = 'desc'
    expect(stale()).toBe(true)
    expect(draft.view.sort.thenBy![1].dir).toBe('asc')
    view.derivedMetric = makeDerivedSpec({ name: '/private/name' })
    expect(smartFolderSharing('/cats', view, '')).toEqual({
      blocked: false, message: 'Everyone with access can see your sort fields and score formula.',
    })
    view.sort.thenBy![0].key = 'password=private'
    expect(smartFolderSharing('/cats', view, '')?.blocked).toBe(true)
  })

  it('does not open, save or mark an invalid imported order as active', () => {
    const invalid = makeViewState({ sort: { kind: 'metric', key: 'noise', dir: 'desc', thenBy: [] } })
    const bad = makeSavedView({ view: invalid })
    expect(normalizeSavedView(invalid)).toBeNull()
    expect(shouldClearActiveSavedView(bad.id, [bad], '/cats', makeViewState())).toBe(true)
    expect(smartFolderSharing('/', invalid, '', 'file')?.blocked).toBe(true)
    expect(() => createSavedViewDraft('Broken', [], '/', invalid)).toThrow(/sort order/)
  })

  it('distinguishes explicit sharing of note filters from links with credentials', () => {
    const view = makeViewState()
    expect(smartFolderSharing('/photos', view, 'token portraits')).toBeNull()
    expect(smartFolderSharing('/photos', view, 'https://example.invalid/x')).toMatchObject({ blocked: false })
    const note = makeViewState({ filters: { and: [{ notesContains: { value: 'draft note' } }] } })
    expect(smartFolderSharing('/', note, '')).toEqual({ blocked: false, message: expect.stringContaining('note text') })
    expect(createSavedViewDraft('Trip', [], '/', note).view).toEqual(note)
    for (const text of [
      'https://example.invalid/x?access_token=private',
      'https%3A%2F%2Fexample.invalid%2Fx%3FX-Amz-Signature%3Dprivate',
      '//me:private@example.invalid/x',
      'password=private',
    ]) {
      const filtered = makeViewState({ filters: { and: [{ urlContains: { value: text } }] } })
      expect(smartFolderSharing('/', filtered, '')?.blocked).toBe(true)
      expect(smartFolderSharing('/', view, text)?.blocked).toBe(true)
      expect(smartFolderSharing('/', view, text)?.message).not.toContain('private')
    }
  })

  it('offers a local export after a permission denial', () => {
    expect(isSmartFolderNoWriteSaveError(new FetchError(403, 'forbidden', '/views'))).toBe(true)
    expect(isSmartFolderNoWriteSaveError(new FetchError(500, 'server error', '/views'))).toBe(false)
  })

  it('warns about private values in a local export without revealing them or blocking downloads', () => {
    const view = makeViewState()
    const notes = makeViewState({ filters: { and: [{ notesNotContains: { value: 'draft note' } }] } })
    expect(smartFolderSharing('/', view, 'coast', 'file')).toBeNull()
    expect(smartFolderSharing('/', notes, '', 'file')).toEqual({
      blocked: false, message: 'The file includes your note filter text.',
    })
    expect(smartFolderSharing('/', view, 'https://example.invalid/x', 'file')).toEqual({
      blocked: false, message: 'The file includes details omitted from links.',
    })
    expect(smartFolderSharing('/', notes, 'password=private', 'file')).toEqual({
      blocked: false, message: 'Check the file for passwords or tokens before sharing.',
    })
  })

  it('exports only the current view even when a shared folder has the same name', () => {
    const peer = makeSavedView({
      query: 'peer search',
      view: makeViewState({ filters: { and: [{ notesContains: { value: 'peer note' } }] } }),
    })
    const view = makeViewState({ sort: { kind: 'builtin', key: 'random', dir: 'asc' } })
    const draft = createSavedViewDraft(peer.name, [peer], '/trip', view, 'coast', 731)
    const file = buildSmartFolderExport(draft)
    expect(file.filename).toBe('lenslet-smart-folder-recent-cats-2.json')
    expect(file.type).toBe('application/json')
    expect(JSON.parse(file.json)).toEqual({
      version: 1,
      views: [{
        id: 'recent-cats-2', name: 'Recent cats', pool: { kind: 'folder', path: '/trip' },
        view, query: 'coast', randomSeed: 731,
      }],
    })
  })

  it('clears the active smart folder when its saved view is missing or stale', () => {
    const savedView = makeSavedView()
    const changedView = makeViewState({
      sort: { kind: 'builtin', key: 'name', dir: 'asc' },
    })

    expect(shouldClearActiveSavedView(null, [savedView], '/cats', savedView.view)).toBe(false)
    expect(shouldClearActiveSavedView('recent-cats', [savedView], '/cats', savedView.view)).toBe(false)
    expect(shouldClearActiveSavedView('missing', [savedView], '/cats', savedView.view)).toBe(true)
    expect(shouldClearActiveSavedView('recent-cats', [savedView], '/dogs', savedView.view)).toBe(true)
    expect(shouldClearActiveSavedView('recent-cats', [savedView], '/cats', changedView)).toBe(true)
  })

  it('saves the query and preserves the seed only when order depends on it', () => {
    const random = makeViewState({ sort: { kind: 'builtin', key: 'random', dir: 'asc' } })
    const draft = createSavedViewDraft('Shuffle', [], '/cats', random, '  tabby ', 123)
    expect(draft).toMatchObject({ query: 'tabby', randomSeed: 123 })
    const active = (query: string, seed: number) => !shouldClearActiveSavedView(
      draft.id, [draft], '/cats', random, query, seed,
    )
    expect(active('tabby', 123)).toBe(true)
    expect(active('tabby', 456)).toBe(false)
    expect(active('tuxedo', 123)).toBe(false)

    const recent = createSavedViewDraft('Recent', [], '/', makeViewState(), '', 123)
    expect(recent).not.toHaveProperty('randomSeed')
    expect(shouldClearActiveSavedView(recent.id, [recent], '/', makeViewState(), '', 456)).toBe(false)
  })

  it('roundtrips derived metric view state when saving a smart folder', () => {
    const viewState = makeViewState({
      sort: { kind: 'metric', key: '@derived/rubric_1', dir: 'desc' },
      selectedMetric: '@derived/rubric_1',
      derivedMetric: makeDerivedSpec(),
      filters: {
        and: [{ metricRange: { key: '@derived/rubric_1', min: 0, max: 10 } }],
      },
    })

    const draft = createSavedViewDraft('Recent cats', [], '/cats', viewState)

    expect(draft.view).toEqual(viewState)
    expect(JSON.parse(buildSmartFolderExport(draft).json).views[0].view).toEqual(viewState)
  })

  it('retains invalid saved derived definitions and marks changed definitions stale', () => {
    const invalidDerived = {
      version: 1,
      id: 'rubric_1',
      name: 'Saved score',
      intercept: null,
      numericTerms: [],
      categoricalTerms: [],
    }
    const savedView = makeSavedView({
      view: makeViewState({
        sort: { kind: 'metric', key: '@derived/rubric_1', dir: 'desc' },
        selectedMetric: '@derived/rubric_1',
        derivedMetric: invalidDerived,
      }),
    })
    const changedSpecView = makeViewState({
      sort: { kind: 'metric', key: '@derived/rubric_1', dir: 'desc' },
      selectedMetric: '@derived/rubric_1',
      derivedMetric: makeDerivedSpec({ intercept: 1 }),
    })

    expect(shouldClearActiveSavedView('recent-cats', [savedView], '/cats', savedView.view)).toBe(false)
    expect(savedView.view.derivedMetric).toEqual(invalidDerived)
    expect(shouldClearActiveSavedView('recent-cats', [savedView], '/cats', changedSpecView)).toBe(true)
  })
})
