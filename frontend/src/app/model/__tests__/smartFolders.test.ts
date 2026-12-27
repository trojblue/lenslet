import { describe, expect, it } from 'vitest'
import { FetchError } from '../../../lib/fetcher'
import type { DerivedMetricSpec, SavedView, ViewState } from '../../../lib/types'
import {
  buildSmartFolderNoWriteExport,
  createSavedViewDraft,
  isSmartFolderNoWriteSaveError,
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
  it('distinguishes explicit sharing of note filters from links with credentials', () => {
    const view = makeViewState()
    expect(smartFolderSharing('/photos', view, 'token portraits')).toBeNull()
    expect(smartFolderSharing('/photos', view, 'https://example.invalid/x')).toMatchObject({ blocked: false })
    const note = makeViewState({ filters: { and: [{ notesContains: { value: 'draft note' } }] } })
    expect(smartFolderSharing('/', note, '')).toEqual({ blocked: false, message: expect.stringContaining('note text') })
    expect(createSavedViewDraft('Trip', [], '/', note).payload.view).toEqual(note)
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

  it('recognizes no-write save failures and builds the fallback export payload', () => {
    const views = [makeSavedView()]
    const fallback = buildSmartFolderNoWriteExport('recent-cats', views)

    expect(isSmartFolderNoWriteSaveError(new FetchError(403, 'forbidden', '/views'))).toBe(true)
    expect(isSmartFolderNoWriteSaveError(new FetchError(500, 'server error', '/views'))).toBe(false)
    expect(fallback.filename).toBe('lenslet-smart-folder-recent-cats.json')
    expect(fallback.type).toBe('application/json')
    expect(JSON.parse(fallback.json)).toEqual({ version: 1, views })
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
    expect(draft.payload).toMatchObject({ query: 'tabby', randomSeed: 123 })
    const active = (query: string, seed: number) => !shouldClearActiveSavedView(
      draft.id, draft.nextViews, '/cats', random, query, seed,
    )
    expect(active('tabby', 123)).toBe(true)
    expect(active('tabby', 456)).toBe(false)
    expect(active('tuxedo', 123)).toBe(false)

    const recent = createSavedViewDraft('Recent', [], '/', makeViewState(), '', 123)
    expect(recent.payload).not.toHaveProperty('randomSeed')
    expect(shouldClearActiveSavedView(recent.id, recent.nextViews, '/', makeViewState(), '', 456)).toBe(false)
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

    expect(draft.payload.view).toEqual(viewState)
    expect(draft.nextViews[0].view).toEqual(viewState)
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
