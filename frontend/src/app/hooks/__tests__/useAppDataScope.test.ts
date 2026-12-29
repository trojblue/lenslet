import { describe, expect, it } from 'vitest'
import {
  browseProjectionForViewState,
  browseProjectionUnavailableReason,
  retainPanelColumns,
  resolveBrowseAnchor,
  resolveBrowseCapabilityKeys,
  type BrowseCapabilityKeys,
} from '../useAppDataScope'

import { evaluateBackendDerivedMetric } from '../../../features/metrics/model/derivedMetric'
import { derivedPanelFields, EMPTY_PANEL_FIELDS, panelRowFields, projectedPanelFields } from '../usePanelFields'

const EMPTY_ROOT_KEYS: BrowseCapabilityKeys = {
  path: '/',
  metricKeys: [],
  categoricalKeys: [],
  ready: false,
}

describe('choosing the ordered gallery window', () => {
  const key = { identity: 'ascending', sessionResetToken: 1, viewerEntryToken: 0 }
  const folder = { path: '/shots/1800.jpg', index: 1799, windowStart: 0, offset: 10, imageHeight: 150 }
  const path = '/shots/1.jpg'
  const gallery = resolveBrowseAnchor(null, key, null, [], null)

  it('keeps a short first page when a photo is selected later in the same filtered visit', () => {
    const filtered = { ...key, identity: 'filtered' }
    const initial = resolveBrowseAnchor(gallery, { ...filtered, initialLimit: 256 }, null, [], null)
    expect(initial).toMatchObject({ mode: 'reorder', initialLimit: 256 })
    expect(resolveBrowseAnchor(initial, filtered, null, [path], null)).toBe(initial)
  })

  it('follows one selected image on reorder, without recentering on subsequent clicks or reading the prefix', () => {
    const reversed = { ...key, identity: 'descending' }
    const anchored = resolveBrowseAnchor(gallery, reversed, null, [path], folder)
    expect(anchored).toMatchObject({ path, mode: 'reorder' })
    expect(resolveBrowseAnchor(anchored, reversed, null, [folder.path], folder)).toBe(anchored)
    const start = { ...anchored, path: null, mode: 'start' as const }
    expect(resolveBrowseAnchor(start, reversed, null, [path], folder)).toBe(start)
    expect(resolveBrowseAnchor(start, key, null, [path], folder)).toMatchObject({ path })
    expect(resolveBrowseAnchor(gallery, reversed, null, [path, folder.path], folder).path).toBeNull()
  })

  it('prefers a direct viewer over saved folder positions, without recentering on in-app viewer navigation', () => {
    const reentry = { ...key, sessionResetToken: 2 }
    expect(resolveBrowseAnchor(gallery, reentry, null, [path], folder).path).toBe(folder.path)
    const top = { ...folder, index: 0, offset: 0 }
    expect(resolveBrowseAnchor(gallery, reentry, null, [path], top).path).toBeNull()
    expect(resolveBrowseAnchor(gallery, reentry, null, [path], { ...folder, index: 696 }))
      .toMatchObject({ path: folder.path, before: 696, fallbackOffset: 0 })
    expect(resolveBrowseAnchor(null, key, path, null, null)).toMatchObject({ path, mode: 'entry' })
    expect(resolveBrowseAnchor(gallery, key, path, null, folder)).toBe(gallery)
    const pasted = { ...key, viewerEntryToken: 1 }
    expect(resolveBrowseAnchor(gallery, pasted, path, null, folder).path).toBe(path)
    const otherFolder = { ...reentry, viewerEntryToken: 1 }
    expect(resolveBrowseAnchor(gallery, otherFolder, path, null, folder).path).toBe(path)
  })

  it('uses a previous visit once, including its row alignment, without changing folder sessions', () => {
    const visit = { ...key, positionToken: 4 }
    const position = { ...folder, index: 4038, windowStart: 3533 }
    const restored = resolveBrowseAnchor(gallery, visit, null, [], position)
    expect(restored).toMatchObject({ path: position.path, before: 505, fallbackOffset: 3533, mode: 'entry' })
    expect(resolveBrowseAnchor(restored, visit, null, [path], position)).toBe(restored)
    const sorted = resolveBrowseAnchor(restored, { ...visit, identity: 'descending' }, null, [path], position)
    expect(sorted).toMatchObject({ path, mode: 'reorder' })
    expect(sorted.before).toBeUndefined()
  })

  it('restores the original selection on exit even when similarity and the gallery use the same filters', () => {
    const linked = resolveBrowseAnchor(null, key, path, null, folder)
    const similarity = resolveBrowseAnchor(linked, { ...key, identity: null }, null, [], folder)
    expect(similarity.path).toBeNull()
    const restored = resolveBrowseAnchor(similarity, key, null, [path], folder)
    expect(restored).toMatchObject({ path, mode: 'reorder' })
    expect(restored.revision).not.toBe(linked.revision)
    expect(resolveBrowseAnchor(similarity, key, null, [], folder).path).toBeNull()
  })
})

describe('resolveBrowseCapabilityKeys', () => {
  it('projects the order, filters and score independently of the chart selector', () => {
    expect(browseProjectionForViewState({
      selectedMetric: 'selected',
      sort: { kind: 'metric', key: 'sorted', dir: 'desc' },
      filters: {
        and: [
          { metricRange: { key: 'filtered', min: 0, max: 1 } },
          { metricMissing: { key: 'partial' } },
          { categoricalIn: { key: 'source_column', values: ['target'] } },
        ],
      },
      derivedMetric: {
        version: 1,
        id: 'rubric_1',
        name: 'Rubric',
        intercept: 0,
        numericTerms: [{ key: 'input', weight: 1, missing: 'invalid', zNormalize: false }],
        categoricalTerms: [],
      },
    })).toEqual({
      metric_keys: ['@derived/rubric_1', 'filtered', 'partial', 'sorted'],
      categorical_keys: ['source_column'],
    })
  })

  it('keeps chart-only fields out of paged galleries and large batches out of the first window', () => {
    const single = { metric_keys: ['contrast'], categorical_keys: ['scene'] }
    const many = { ...single, metric_keys: ['alignment', 'contrast'] }
    expect(panelRowFields('metrics', single, { and: [] }, 1, 250000)).toBe(EMPTY_PANEL_FIELDS)
    expect(panelRowFields('metrics', many, { and: [] }, 1)).toBe(EMPTY_PANEL_FIELDS)
    expect(panelRowFields('metrics', single, { and: [] }, 1, 100)).toBe(single)
    expect(panelRowFields('metrics', many, { and: [] }, 1001, 250000)).toBe(many)
    expect(panelRowFields('derived', many, { and: [] }, 0, 250000)).toBe(many)
    expect(panelRowFields('metrics', many, { and: [{ starsNotIn: { values: [1] } }] }, 1, 250000)).toBe(many)
    expect(projectedPanelFields(many, single)).toBe(false)
    expect(projectedPanelFields(single, { ...single, categorical_keys: [] })).toBe(false)
    expect(projectedPanelFields(single, many)).toBe(true)
  })

  it('requests the default score input and only the available fields after an edit', () => {
    const score = evaluateBackendDerivedMetric({
      items: [], metricKeys: ['composition', 'sharpness'], categoricalKeys: ['lighting'],
    })
    expect(derivedPanelFields(score)).toEqual({ metric_keys: ['composition'], categorical_keys: [] })
    expect(derivedPanelFields(score, {
      metric_keys: ['sharpness', 'removed'], categorical_keys: ['lighting', 'unknown'],
    })).toEqual({ metric_keys: ['sharpness'], categorical_keys: ['lighting'] })
  })

  it('reuses requested columns across tabs and retires large offscreen batches', () => {
    const fields = ['composition', 'sharpness']
    expect(retainPanelColumns(fields, [])).toBe(fields)
    expect(retainPanelColumns(fields, ['sharpness'])).toBe(fields)
    expect(retainPanelColumns(fields, ['exposure'])).toEqual(['composition', 'exposure', 'sharpness'])
    const batch = Array.from({ length: 24 }, (_, i) => 'metric-' + i)
    expect(retainPanelColumns(fields, batch)).toEqual(batch)
    expect(retainPanelColumns(batch, fields)).toEqual(fields)
  })

  it('keeps required filters when optional panel columns reach the projection limits', () => {
    const fields = Array.from({ length: 70 }, (_, i) => 'field-' + i)
    const result = browseProjectionForViewState({
      sort: {
        kind: 'metric', key: 'sort', dir: 'asc',
        thenBy: [{ kind: 'builtin', key: 'rating', dir: 'desc' }, { kind: 'metric', key: 'detail', dir: 'desc' }],
      },
      filters: { and: [
        { metricRange: { key: 'filtered', min: 0, max: 1 } },
        { categoricalIn: { key: 'category', values: ['one'] } },
      ] },
    }, { metric_keys: fields, categorical_keys: fields })
    expect(result.metric_keys).toHaveLength(64)
    expect(result.categorical_keys).toHaveLength(32)
    expect(result.metric_keys).toEqual(expect.arrayContaining(['sort', 'filtered', 'detail']))
    expect(result.categorical_keys).toContain('category')
  })

  it('reports projection overflow instead of silently dropping filter fields', () => {
    const projection = browseProjectionForViewState({
      selectedMetric: undefined,
      sort: { kind: 'builtin', key: 'name', dir: 'asc' },
      filters: {
        and: Array.from({ length: 65 }, (_, index) => ({
          metricRange: { key: `metric_${index}`, min: 0, max: 1 },
        })),
      },
    })

    expect(projection.metric_keys).toHaveLength(65)
    expect(browseProjectionUnavailableReason(projection)).toContain('more than 64')
  })

  it('keeps known scope metric keys while a same-scope browse query refetches', () => {
    const loaded = resolveBrowseCapabilityKeys('/', {
      path: '/',
      metric_keys: ['quality_score'],
      categorical_keys: ['source_column'],
    }, EMPTY_ROOT_KEYS)

    expect(loaded.ready).toBe(true)

    const refetching = resolveBrowseCapabilityKeys('/', undefined, loaded)

    expect(refetching).toBe(loaded)
    expect(refetching.metricKeys).toEqual(['quality_score'])
    expect(refetching.categoricalKeys).toEqual(['source_column'])
    expect(refetching.ready).toBe(true)
  })

  it('does not carry stale metric keys across folder changes', () => {
    const loaded = resolveBrowseCapabilityKeys('/', {
      path: '/',
      metric_keys: ['quality_score'],
      categorical_keys: ['source_column'],
    }, EMPTY_ROOT_KEYS)

    const nextFolder = resolveBrowseCapabilityKeys('/other', undefined, loaded)

    expect(nextFolder).toEqual({
      path: '/other',
      metricKeys: [],
      categoricalKeys: [],
      ready: false,
    })
  })

  it('treats a returned empty key list as ready backend metadata', () => {
    const loaded = resolveBrowseCapabilityKeys('/empty', {
      path: '/empty',
      metric_keys: [],
      categorical_keys: [],
    }, EMPTY_ROOT_KEYS)

    expect(loaded).toEqual({
      path: '/empty',
      metricKeys: [],
      categoricalKeys: [],
      ready: true,
    })
  })
})
