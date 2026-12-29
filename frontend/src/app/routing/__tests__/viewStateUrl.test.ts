import { describe, expect, it } from 'vitest'
import {
  INVALID_SORT_ORDER,
  buildGalleryLink,
  buildSharedViewStateSearch,
  buildViewLink,
  readSharedViewStateFromSearch,
  readSharedTool,
} from '../viewStateUrl'
import { readSimilarityRoute, withSimilarityRoute } from '../similarity'
import type { DerivedMetricSpec, ViewState } from '../../../lib/types'

const DEFAULT_VIEW_STATE: ViewState = {
  filters: { and: [] },
  sort: { kind: 'builtin', key: 'added', dir: 'desc' },
}

function makeDerivedMetric(): DerivedMetricSpec {
  return {
    version: 1,
    id: 'score_v1',
    name: 'Score v1',
    intercept: 0,
    numericTerms: [{ key: 'raw_score', weight: 1, missing: 'invalid', zNormalize: false }],
    categoricalTerms: [],
  }
}

describe('copying a gallery view', () => {
  const address = 'https://u:pw@example.org:7443/lenslet/?token=secret&tool=derived&column=other#/old'
  const path = '/Run 11/Rejected #2'
  const view = { viewState: DEFAULT_VIEW_STATE, query: '', randomSeed: 42, similarityActive: false }

  it('shares open bounds as omitted fields with the exact threshold and search', () => {
    const filters = { and: [
      { metricMissing: { key: 'partial' } },
      { metricRange: { key: 'confidence', max: 0.3 } },
      { metricRange: { key: 'quality', min: 0 } },
      { metricRange: { key: 'loss', max: 1.23456789e-12 } },
    ] }
    const viewState = { ...DEFAULT_VIEW_STATE, filters }
    const url = new URL(buildViewLink(address, path, { ...view, viewState, query: 'step' })!)
    expect(JSON.parse(url.searchParams.get('filters')!)).toStrictEqual(filters)
    expect(readSharedViewStateFromSearch(url.search)).toMatchObject({ query: 'step', viewState })
  })

  it('opens a filtered image in the reviewed ancestor and omits duplicate or partial links', () => {
    const imagePath = path + '/Run A/step + 1.jpg'
    const viewState = { ...DEFAULT_VIEW_STATE, sort: { kind: 'builtin', key: 'row', dir: 'asc' } as const }
    const result = { ...view, viewState, query: 'step', imagePath }
    const url = new URL(buildViewLink(address, path, result)!)
    expect(url.hash).toBe('#!2/Run%2011/Rejected%20%232/Run%20A/step%20%2B%201.jpg')
    expect(url.search).toBe('?q=step&sort=builtin%3Arow%3Aasc')
    expect(url.username + url.password).toBe('')
    expect(buildViewLink(address, '/Run 1', result)).toBeNull()
    expect(buildViewLink(address, path, { ...result, query: '' })).toBeNull()
    expect(buildViewLink(address, path, { ...result, query: 'token=private' })).toBeNull()
  })

  it('copies the exact filters, query and shuffle without credentials, tool state or unrelated fields', () => {
    const result: ViewState = {
      sort: { kind: 'builtin', key: 'random', dir: 'asc' },
      filters: { and: [{ starsIn: { values: [3] } }, { categoricalIn: { key: 'set', values: ['雨 + sun'] } }] },
    }
    const viewState = { ...result, selectedMetric: 'weight', derivedMetric: makeDerivedMetric() }
    const url = new URL(buildViewLink(address, path, { ...view, query: 'night & day', viewState })!)
    expect(url.origin + url.pathname + url.hash).toBe('https://example.org:7443/lenslet/#/Run%2011/Rejected%20%232')
    expect(url.username + url.password).toBe('')
    expect([...url.searchParams.keys()].sort()).toEqual(['filters', 'q', 'random_seed', 'sort'])
    expect(readSharedViewStateFromSearch(url.search)).toMatchObject({
      query: 'night & day', randomSeed: 42, viewState: result,
    })
  })

  it('offers no duplicate default view and never silently drops a private clause or query', () => {
    expect(buildViewLink(address, path, view)).toBeNull()
    for (const query of ['token=private', 'C:\\private\\photo.jpg', 'https%3A%2F%2Fexample.org', '/mnt/private']) {
      expect(buildViewLink(address, path, { ...view, query })).toBeNull()
    }
    const privateViews: ViewState[] = [
      { ...DEFAULT_VIEW_STATE, filters: { and: [{ metricMissing: { key: '/private/key' } }] } },
      { ...DEFAULT_VIEW_STATE, filters: { and: [{ starsIn: { values: [5] } }, { notesContains: { value: 'note' } }] } },
      { ...DEFAULT_VIEW_STATE, filters: { and: [{ urlContains: { value: 'source' } }] } },
      { ...DEFAULT_VIEW_STATE, filters: { and: [{ categoricalIn: { key: '/private/key', values: ['tag'] } }] } },
      { ...DEFAULT_VIEW_STATE, sort: { kind: 'metric', key: 'signature=private', dir: 'asc' } },
    ]
    for (const viewState of privateViews) expect(buildViewLink(address, path, { ...view, viewState })).toBeNull()
  })

  it.each([
    { metricRange: { key: '@derived/score_v1', min: 0.25, max: 0.5 } },
    { metricMissing: { key: '@derived/score_v1' } },
  ])('includes the score required by %o and refuses an unresolved or private formula', (clause) => {
    const score = makeDerivedMetric()
    const viewState: ViewState = {
      ...DEFAULT_VIEW_STATE, derivedMetric: score,
      filters: { and: [clause] },
    }
    const link = () => buildViewLink(address, path, { ...view, viewState })
    expect(readSharedViewStateFromSearch(new URL(link()!).search).viewState).toEqual(viewState)
    score.name = 'api_key=private'
    expect(link()).toBeNull()
    viewState.derivedMetric = null
    expect(link()).toBeNull()
  })

  it('shares a public similarity origin and refuses an upload, invalid source or different folder', () => {
    const route = { folder: path, path: '/Run 2/1.jpg', embedding: 'image', minimum: 0.5, limit: 24 }
    const source = new URL(address)
    const link = () => buildViewLink(source.href, path, { ...view, similarityActive: true })
    for (const kind of ['private', 'invalid']) {
      source.searchParams.set('similar', kind)
      expect(link()).toBeNull()
    }
    source.search = withSimilarityRoute(source.search, route)
    expect(readSimilarityRoute(new URL(link()!).search)).toEqual(route)
    const crossFolder = buildViewLink(source.href, path, {
      ...view, similarityActive: true, imagePath: '/Run 9/photo.jpg',
    })
    expect(new URL(crossFolder!).hash).toBe('#!/Run%209/photo.jpg')
    expect(readSimilarityRoute(new URL(crossFolder!).search)).toEqual(route)
    expect(buildViewLink(source.href, '/', { ...view, similarityActive: true })).toBeNull()
  })
})

describe('shared view-state URL params', () => {
  const fields = ['builtin:rating:desc', 'metric:asc:noise:α + β', 'metric:desc:@derived/score_v1', 'metric:asc:rating']
  const ordered: ViewState = {
    filters: { and: [] },
    sort: {
      kind: 'builtin', key: 'rating', dir: 'desc',
      thenBy: [
        { kind: 'metric', key: 'noise:α + β', dir: 'asc' },
        { kind: 'metric', key: '@derived/score_v1', dir: 'desc' },
        { kind: 'metric', key: 'rating', dir: 'asc' },
      ],
    },
    derivedMetric: makeDerivedMetric(),
  }

  it('keeps all four fields and a secondary score across scoped image, folder and filtered view links', () => {
    const source = 'https://example.org/'
    const imagePath = '/Run/Day/photo #1.jpg'
    const view = { viewState: ordered, query: 'photo', imagePath, randomSeed: 3, similarityActive: false }
    const link = new URL(buildViewLink(source, '/Run', view)!)
    expect(link.searchParams.getAll('sort')).toEqual(fields)
    expect(link.hash).toBe('#!1/Run/Day/photo%20%231.jpg')
    expect(readSharedViewStateFromSearch(link.search)).toMatchObject({ viewState: ordered, query: 'photo' })
    for (const type of ['image', 'folder'] as const) {
      const copy = new URL(buildGalleryLink(link.href, type === 'image' ? imagePath : '/Run', type))
      expect(copy.searchParams.getAll('sort')).toEqual(fields)
      expect(readSharedViewStateFromSearch(copy.search)).toMatchObject({ viewState: ordered, query: '' })
      expect(copy.hash).toBe(type === 'image' ? link.hash : '#/Run')
    }
    expect(buildViewLink(source, '/Run', { ...view, viewState: { ...ordered, derivedMetric: null } })).toBeNull()
  })

  it('writes once, removes stale fields on replacement and keeps order independent of other query params', () => {
    const viewState: ViewState = { ...ordered, filters: { and: [{ starsIn: { values: [5] } }] } }
    const link = buildSharedViewStateSearch('?random_seed=5&ref=tag', viewState)
    expect(buildSharedViewStateSearch(link, viewState)).toBe(link)
    expect(new URLSearchParams(link).getAll('sort')).toEqual(fields)
    const table: ViewState = { filters: { and: [] }, sort: { kind: 'builtin', key: 'row', dir: 'asc' } }
    expect(buildSharedViewStateSearch(link, table)).toBe('?ref=tag&sort=builtin%3Arow%3Aasc')
    expect(buildSharedViewStateSearch(link, DEFAULT_VIEW_STATE)).toBe('?ref=tag')
  })

  it('does not salvage a prefix or restore local preferences from a malformed order', () => {
    for (const order of [
      ['bad-sort'], ['metric:asc:'], ['builtin:rating:up'], [''],
      ['builtin:rating:desc', 'metric:asc:'], ['oops', 'metric:asc:x'],
      ['metric:asc:x', 'metric:desc:x'], ['metric:asc:x', 'metric:asc: name'],
      ['metric:asc:x', 'builtin:row:asc'], ['builtin:random:desc', 'metric:asc:x'],
      ['metric:asc:x', ''], ['metric:asc:x', 'metric:up:y'], [...fields, 'metric:asc:extra'],
    ]) {
      const search = new URLSearchParams(order.map(value => ['sort', value])).toString()
      expect(readSharedViewStateFromSearch(search, ordered)).toMatchObject({
        viewState: DEFAULT_VIEW_STATE, unsupportedMetricIntent: INVALID_SORT_ORDER,
      })
    }
  })

  it('removes the entire order if any field or required formula is private', () => {
    const source = 'https://example.org/'
    const view = { viewState: ordered, query: '', randomSeed: 7, similarityActive: false }
    const publicLink = buildSharedViewStateSearch('', ordered)
    const privateScore = { ...makeDerivedMetric(), categoricalTerms: [{ key: 'type', value: '/private/tag', weight: 2 }] }
    const raw = new URLSearchParams(publicLink)
    raw.set('derived_metric', JSON.stringify(privateScore))
    for (const suffix of [raw.toString(), 'sort=builtin:rating:desc&sort=metric:asc:api_key=private']) {
      const url = new URL(source + '?' + suffix + '#/Run')
      const state = readSharedViewStateFromSearch(url.search).viewState
      expect(buildSharedViewStateSearch(publicLink, state)).toBe('')
      expect(buildViewLink(url.href, '/Run', { ...view, viewState: state })).toBeNull()
      expect(buildGalleryLink(url.href, '/Run', 'folder')).toBe(source + '#/Run')
      expect(buildGalleryLink(url.href, '/Run/a.jpg', 'image')).toBe(source + '#!/Run/a.jpg')
    }
    // A safe score has no purpose in a plain folder link once a different
    // field in the order makes the order itself private.
    const mixed = new URL(source + publicLink)
    mixed.searchParams.delete('sort')
    mixed.searchParams.append('sort', 'metric:asc:@derived/score_v1')
    mixed.searchParams.append('sort', 'metric:asc:/private/path')
    expect(buildGalleryLink(mixed.href, '/Run', 'folder')).toBe(source + '#/Run')
  })

  it('copies only the recursive scope and order, even from a private filtered gallery', () => {
    const order = 'sort=builtin%3Arandom%3Aasc&random_seed=731'
    const address = `https://example.org/?${order}&q=private&filters=secret&token=abc`
    const photo = '/Run 1/Day/one.jpg'
    const copy = (suffix: string) => buildGalleryLink(address + suffix, photo, 'image')
    expect(copy('#/')).toBe(`https://example.org/?${order}#!0/Run%201/Day/one.jpg`)
    expect(copy('#/Run%201')).toBe(`https://example.org/?${order}#!1/Run%201/Day/one.jpg`)
    expect(copy('#/Run%201/Day')).toBe(`https://example.org/?${order}#!/Run%201/Day/one.jpg`)
    expect(copy('&similar=private#/')).toBe(copy('#/Run%201/Day'))
  })

  it('copies a scoped link with the same order and no inherited credentials or filters', () => {
    const address = 'https://name:pw@example.org:7443/lenslet/?token=secret&sort=builtin:name:asc&q=person&tool=metrics#/old'
    const folder = buildGalleryLink(address, '/Run #2/100% /雨', 'folder')
    expect(folder).toBe('https://example.org:7443/lenslet/?sort=builtin%3Aname%3Aasc#/Run%20%232/100%25%20/%E9%9B%A8')
    const shuffle = 'https://example.org/?sort=builtin:random:desc&random_seed=3&filters=abc'
    expect(buildGalleryLink(shuffle, '/test%20.jpg', 'image')).toBe(
      'https://example.org/?sort=builtin%3Arandom%3Adesc&random_seed=3#!/test%2520.jpg',
    )
  })

  it('only sends a score when it is needed to restore the order and is safe to share', () => {
    const score = makeDerivedMetric()
    const view: ViewState = { ...DEFAULT_VIEW_STATE, derivedMetric: score }
    const link = () => buildGalleryLink('https://example.org/' + buildSharedViewStateSearch('', view), '/', 'folder')
    expect(link()).toBe('https://example.org/#/')
    view.sort = { kind: 'metric', key: '@derived/score_v1', dir: 'asc' }
    expect(readSharedViewStateFromSearch(new URL(link()).search).viewState).toEqual(view)
    score.name = 'token=private'
    expect(link()).toBe('https://example.org/#/')
  })

  it('shares the active tool and the chosen fields without exposing draft form values', () => {
    const state = { ...DEFAULT_VIEW_STATE, selectedMetric: 'exposure score', selectedCategorical: 'lighting' }
    const search = buildSharedViewStateSearch('?ref=demo', state, { tool: 'metrics' })
    expect(readSharedTool(search)).toBe('metrics')
    expect(readSharedViewStateFromSearch(search).viewState).toEqual(state)
    expect(buildSharedViewStateSearch(search, DEFAULT_VIEW_STATE, { tool: 'folders' })).toBe('?ref=demo')
    expect(readSharedTool('?tool=bad')).toBe('folders')
  })

  it('omits private sources and notes from links while retaining ordinary filters', () => {
    const view: ViewState = {
      ...DEFAULT_VIEW_STATE,
      filters: { and: [
        { notesContains: { value: 'private note' } },
        { urlContains: { value: 'private source' } },
        { categoricalIn: { key: 'alternate', values: ['/private/photos'] } },
        { starsIn: { values: [4] } },
      ] },
    }
    const url = buildSharedViewStateSearch('', view, { query: 'https://example.org/?token=private' })
    expect(url).not.toContain('private')
    expect(readSharedViewStateFromSearch(url).viewState.filters.and).toEqual([{ starsIn: { values: [4] } }])
    expect(view.filters.and).toHaveLength(4)
  })

  it.each(['row', 'rating'] as const)('shares %s ordering without treating it as a metric', (key) => {
    for (const dir of ['asc', 'desc'] as const) {
      const sort = { kind: 'builtin', key, dir } as const
      const search = buildSharedViewStateSearch('?random_seed=31', { ...DEFAULT_VIEW_STATE, sort })
      const copy = buildGalleryLink(`https://gallery.test/${search}`, '/Run 2', 'folder')
      const address = new URL(copy)
      expect(address.searchParams.get('sort')).toBe(`builtin:${key}:${dir}`)
      expect(address.searchParams.has('random_seed')).toBe(false)
      expect(readSharedViewStateFromSearch(address.search, DEFAULT_VIEW_STATE).viewState.sort).toEqual(sort)
    }
  })

  it('round-trips metric sort and categorical filters', () => {
    const viewState: ViewState = {
      sort: { kind: 'metric', key: 'dpo_preference_score', dir: 'desc' },
      filters: {
        and: [
          { categoricalIn: { key: 'source_column', values: ['ptv03'] } },
        ],
      },
    }

    const search = buildSharedViewStateSearch('', viewState)
    const restored = readSharedViewStateFromSearch(search, DEFAULT_VIEW_STATE)

    expect(new URLSearchParams(search).get('sort')).toBe('metric:desc:dpo_preference_score')
    expect(restored.viewState).toEqual(viewState)
    expect(restored.hasSharedAnalysisState).toBe(true)
    expect(restored.hasSharedViewState).toBe(true)
  })

  it('removes default sort and empty filters while preserving unrelated params', () => {
    const search = buildSharedViewStateSearch(
      '?foo=bar&sort=metric%3Adesc%3Ascore&filters=%7B%22and%22%3A%5B%5D%7D',
      DEFAULT_VIEW_STATE,
    )

    expect(search).toBe('?foo=bar')
  })

  it('keeps metric keys with delimiter characters intact', () => {
    const viewState: ViewState = {
      sort: { kind: 'metric', key: 'score:human:dpo', dir: 'asc' },
      filters: { and: [] },
    }

    const restored = readSharedViewStateFromSearch(
      buildSharedViewStateSearch('', viewState),
      DEFAULT_VIEW_STATE,
    )

    expect(restored.viewState.sort).toEqual(viewState.sort)
  })

  it('keeps an applied score when leaving its editor without sorting or filtering', () => {
    const view = { ...DEFAULT_VIEW_STATE, derivedMetric: makeDerivedMetric() }
    const editing = buildSharedViewStateSearch('', view, { tool: 'derived' })
    const browsing = buildSharedViewStateSearch(editing, view, { tool: 'folders' })
    expect(readSharedViewStateFromSearch(browsing).viewState).toEqual(view)
    view.derivedMetric.name = '/private/path'
    expect(buildSharedViewStateSearch(browsing, view)).toBe('')
  })

  it('includes the score used to rank and filter a shared view', () => {
    const derivedMetric = makeDerivedMetric()
    const viewState: ViewState = {
      sort: { kind: 'metric', key: '@derived/score_v1', dir: 'desc' },
      filters: {
        and: [{ metricRange: { key: '@derived/score_v1', min: 0, max: 10 } }],
      },
      derivedMetric,
    }

    const search = buildSharedViewStateSearch('', viewState)
    const params = new URLSearchParams(search)
    const restored = readSharedViewStateFromSearch(search, DEFAULT_VIEW_STATE)

    expect(params.get('derived_metric')).toBe(JSON.stringify(derivedMetric))
    expect(restored.viewState).toEqual(viewState)
  })

  it('does not report shared state when no Lenslet view params are present', () => {
    expect(readSharedViewStateFromSearch('?foo=bar', DEFAULT_VIEW_STATE)).toEqual({
      viewState: DEFAULT_VIEW_STATE,
      query: '',
      randomSeed: null,
      unsupportedMetricIntent: null,
      hasSharedAnalysisState: false,
      hasSharedViewState: false,
    })
  })

  it('round-trips query, active random seed, and unsupported metric intent', () => {
    const viewState: ViewState = {
      sort: { kind: 'builtin', key: 'random', dir: 'asc' },
      filters: { and: [] },
    }
    const search = buildSharedViewStateSearch('', viewState, {
      query: '  tabby   cats ',
      randomSeed: 12345,
      unsupportedMetricIntent: 'derived metric unavailable',
    })
    const params = new URLSearchParams(search)
    const restored = readSharedViewStateFromSearch(search, DEFAULT_VIEW_STATE)

    expect(params.get('q')).toBe('tabby cats')
    expect(params.get('random_seed')).toBe('12345')
    expect(params.get('unsupported_metric_intent')).toBe('derived metric unavailable')
    expect(restored.query).toBe('tabby cats')
    expect(restored.randomSeed).toBe(12345)
    expect(restored.unsupportedMetricIntent).toBe('derived metric unavailable')
    expect(restored.viewState.sort).toEqual(viewState.sort)
  })

  it('keeps explicit URL analysis state ahead of conflicting fallback preferences', () => {
    const fallback: ViewState = {
      sort: { kind: 'metric', key: 'saved_score', dir: 'desc' },
      filters: { and: [{ starsIn: { values: [5] } }] },
      selectedMetric: 'saved_score',
      derivedMetric: { ...makeDerivedMetric(), id: 'saved_score' },
    }

    const restored = readSharedViewStateFromSearch(
      '?sort=builtin:name:asc&q=shared',
      fallback,
    )

    expect(restored.viewState).toEqual({
      sort: { kind: 'builtin', key: 'name', dir: 'asc' },
      filters: { and: [] },
    })
    expect(restored.query).toBe('shared')
  })
})
