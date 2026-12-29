import { afterEach, describe, expect, it, vi } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import { BACKEND_BROWSE_PAGE_SIZE } from '../../lib/constants'
import { bindWorkspace } from '../../lib/workspace'
import { api, buildFolderQuery } from '../client'
import {
  cancelBrowseRequests,
  getBrowseRequestBudgetSnapshot,
  resetBrowseRequestBudgetForTests,
} from '../requestBudget'
import {
  analysisQueryKey,
  browseQueryKey,
  buildBrowseQueryRequest,
  buildFacetFieldQueryStates,
  facetFieldBatches,
  folderCountQueryOptions,
  folderFacetsQueryKey,
  folderQueryKey,
  folderQueryOptions,
  mergeBrowseFacetPayloads,
  planFacetBatches,
  projectedWindowSeed,
  pruneBrowseQueryVariants,
  resetSemanticQueryRevisionForTests,
  semanticQueryRevision,
  shouldRemoveRecursiveFolderQuery,
  shouldRetainRecursiveFolderQuery,
  windowRequestToken,
  type BrowseQueryOptions,
} from '../folders'

afterEach(() => {
  vi.restoreAllMocks()
  cancelBrowseRequests()
  resetBrowseRequestBudgetForTests()
  resetSemanticQueryRevisionForTests()
})

describe('folder api query helpers', () => {
  it('binds every gallery projection and similarity lookup to the displayed image column', async () => {
    vi.stubGlobal('window', { location: new URL('http://gallery.test') })
    const unbind = bindWorkspace('gallery', 'http://gallery.test', vi.fn(), () => 'original')
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ items: [], folders: [], total_items: 0 }), {
        status: 200, headers: { 'content-type': 'application/json' },
      }),
    )
    const query = buildBrowseQueryRequest({
      path: '/', recursive: true, filters: { and: [] }, sort: { kind: 'builtin', key: 'name', dir: 'asc' },
    })
    try {
      await Promise.all([
        api.getFolder('/'), api.getFolderCount('/'), api.getFolderFields('/'), api.getFolderPaths(),
        api.getFolderFacets('/'), api.queryFolderFacets(query), api.queryFolder(query),
        api.search('photo', '/'),
        api.searchEmbeddings({ embedding: 'clip', query: { kind: 'path', path: '/photo.png' } }),
      ])
      expect(fetchSpy).toHaveBeenCalledTimes(9)
      for (const [, init] of fetchSpy.mock.calls) {
        expect(new Headers(init?.headers).get('X-Lenslet-Image-Column')).toBe('original')
      }
    } finally {
      unbind()
      vi.unstubAllGlobals()
    }
  })

  it('builds recursive query params', () => {
    const query = buildFolderQuery('/shots', { recursive: true })
    const params = new URLSearchParams(query)

    expect(params.get('path')).toBe('/shots')
    expect(params.get('recursive')).toBe('1')
  })

  it('builds recursive count-only query params', () => {
    const query = buildFolderQuery('/shots', { recursive: true, countOnly: true })
    const params = new URLSearchParams(query)

    expect(params.get('recursive')).toBe('1')
    expect(params.get('count_only')).toBe('1')
  })

  it('fetches folder paths from the dedicated endpoint', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ paths: ['/', '/shots', '/shots/day-1'] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )

    await expect(api.getFolderPaths()).resolves.toEqual({
      paths: ['/', '/shots', '/shots/day-1'],
    })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(String(fetchSpy.mock.calls[0][0])).toContain('/folders/paths')
  })

  it('fetches recursive folder counts as numbers', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ path: '/shots', generated_at: 1, items: [], folders: [], total_items: 42 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )

    await expect(api.getFolderCount('/shots')).resolves.toBe(42)
    const url = new URL(String(fetchSpy.mock.calls[0][0]), 'http://localhost')
    expect(url.pathname).toBe('/folders')
    expect(url.searchParams.get('path')).toBe('/shots')
    expect(url.searchParams.get('recursive')).toBe('1')
    expect(url.searchParams.get('count_only')).toBe('1')
  })

  it.each([
    ['visible', undefined, ['/folders/fields', '/folders/query', '/', '/album']],
    ['demand', undefined, ['/', '/folders/fields', '/folders/query', '/album']],
    ['visible', 'visible', ['/folders/fields', '/', '/album', '/folders/query']],
  ] as const)('prioritizes the schema, ancestor listings and active page (tree %s, page %s)', async (tree, page, order) => {
    const client = new QueryClient()
    const started: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const { pathname, searchParams } = new URL(String(url), 'http://localhost')
      started.push(pathname === '/folders' ? searchParams.get('path')! : pathname)
      return Response.json({ items: [], folders: [], total_items: 0 })
    })
    const body = buildBrowseQueryRequest({
      path: '/', filters: { and: [] }, sort: { kind: 'builtin', key: 'name', dir: 'asc' },
    })
    // The child tree registers both reads before the parent registers the page.
    await Promise.all([
      client.fetchQuery(folderQueryOptions('/', false, { countOnly: true, priority: tree })),
      api.getFolderCount('/album'),
      api.getFolderFields('/'),
      api.queryFolder(body, { priority: page }),
    ])
    client.clear()
    expect(started).toEqual(order)
  })

  it('posts query-shaped folder facets to the dedicated endpoint', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          version: 1,
          path: '/shots',
          generated_at: 'test',
          total_items: 2,
          metric_keys: [],
          categorical_keys: ['original_source'],
          metrics: {},
          categoricals: {
            original_source: {
              values: [{ value: 'gt', population_count: 2 }],
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )

    const body = buildBrowseQueryRequest({
      path: '/shots',
      recursive: true,
      filters: { and: [{ categoricalIn: { key: 'source', values: ['gt'] } }] },
      sort: { kind: 'builtin', key: 'added', dir: 'desc' },
      textQuery: 'cat',
      randomSeed: 7,
    })
    await expect(api.queryFolderFacets(body)).resolves.toMatchObject({
      path: '/shots',
      categoricals: {
        original_source: {
          values: [{ value: 'gt', population_count: 2 }],
        },
      },
    })
    const [requestUrl, init] = fetchSpy.mock.calls[0]
    const url = new URL(String(requestUrl), 'http://localhost')
    expect(url.pathname).toBe('/folders/facets')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual(body)
  })

  it('builds canonical browse-query request bodies', () => {
    const request = buildBrowseQueryRequest({
      path: 'shots',
      recursive: true,
      filters: {
        and: [
          { nameContains: { value: ' cat ' } },
          { categoricalIn: { key: 'source_column', values: ['target'] } },
          { starsIn: { values: [] } },
        ],
      },
      sort: { kind: 'metric', key: 'score', dir: 'desc' },
      textQuery: '  tabby   cat ',
      randomSeed: 123,
    })

    expect(request).toEqual({
      path: '/shots',
      recursive: true,
      offset: 0,
      limit: BACKEND_BROWSE_PAGE_SIZE,
      filters: {
        and: [
          { nameContains: { value: 'cat' } },
          { categoricalIn: { key: 'source_column', values: ['target'] } },
        ],
      },
      sort: { kind: 'metric', key: 'score', dir: 'desc' },
      text_query: 'tabby cat',
      random_seed: 123,
      derived_metric: null,
      unsupported_metric_intent: null,
      projection: { metric_keys: [], categorical_keys: [] },
    })
  })

  it('anchors only the initial browse window and keeps analysis identity stable', () => {
    const base: BrowseQueryOptions = {
      path: '/shots',
      recursive: true,
      filters: { and: [] },
      sort: { kind: 'builtin', key: 'name', dir: 'asc' },
    }
    const anchored = { ...base, anchorPath: '/shots/img0792.jpg' }

    expect(buildBrowseQueryRequest(anchored, 0).anchor_path).toBe('/shots/img0792.jpg')
    expect(buildBrowseQueryRequest(anchored, 1000).anchor_path).toBeUndefined()
    const prefix = buildBrowseQueryRequest(anchored, { before: 701 })
    expect(prefix).toMatchObject({ offset: 0, limit: 701 })
    expect(prefix.anchor_path).toBeUndefined()
    expect(buildBrowseQueryRequest(anchored, { before: 28500 })).toMatchObject({
      offset: 27500, limit: 1000,
    })
    expect(analysisQueryKey(anchored)).toEqual(analysisQueryKey(base))
    expect(folderFacetsQueryKey(anchored)).toEqual(folderFacetsQueryKey(base))
    expect(windowRequestToken(anchored, 0)).not.toEqual(windowRequestToken(base, 0))
    const positioned = { ...anchored, anchorBefore: 502, anchorOffset: 290 }
    expect(buildBrowseQueryRequest(positioned)).toMatchObject({ offset: 290, anchor_before: 502, anchor_path: anchored.anchorPath })
    expect(buildBrowseQueryRequest(positioned, 1290).offset).toBe(1290)
    expect(buildBrowseQueryRequest(positioned, { before: 290 })).toMatchObject({ offset: 0, limit: 290 })
    expect(analysisQueryKey(positioned)).toEqual(analysisQueryKey(base))
    expect(windowRequestToken(positioned, 0)).not.toEqual(windowRequestToken(anchored, 0))
  })

  it('shortens only the first unanchored page without changing the analyzed population', () => {
    const base: BrowseQueryOptions = {
      path: '/shots', filters: { and: [{ metricRange: { key: 'score', min: 0.5 } }] },
      sort: { kind: 'metric', key: 'score', dir: 'desc' },
    }
    const fast = { ...base, initialLimit: 256 }
    expect(buildBrowseQueryRequest(fast)).toMatchObject({ offset: 0, limit: 256 })
    expect(buildBrowseQueryRequest(fast, 256)).toMatchObject({ offset: 256, limit: 1000 })
    expect(buildBrowseQueryRequest(fast, { before: 320 })).toMatchObject({ offset: 0, limit: 320 })
    expect(buildBrowseQueryRequest({ ...fast, limit: 100 }).limit).toBe(100)
    for (const anchor of [{ anchorIndex: 0 }, { anchorValue: 0 }, { anchorPath: '/shots/a.jpg' }]) {
      expect(buildBrowseQueryRequest({ ...fast, ...anchor }).limit).toBe(1000)
    }
    expect(analysisQueryKey(fast)).toEqual(analysisQueryKey(base))
    expect(windowRequestToken(fast)).not.toEqual(windowRequestToken(base))
  })

  it('seeks by filtered index without re-anchoring adjacent pages or changing the population', () => {
    const base: BrowseQueryOptions = {
      path: '/shots', filters: { and: [] }, sort: { kind: 'builtin', key: 'name', dir: 'asc' },
    }
    const seek = { ...base, anchorIndex: 199999 }
    const resolved = { ...seek, anchorPath: '/shots/chosen.jpg' }
    expect(buildBrowseQueryRequest(seek)).toMatchObject({ offset: 199499, limit: 1000 })
    expect(buildBrowseQueryRequest(resolved).anchor_path).toEqual(resolved.anchorPath)
    expect(buildBrowseQueryRequest(resolved, 200499).offset).toBe(200499)
    expect(buildBrowseQueryRequest(resolved, { before: 199499 }).offset).toBe(198499)
    expect(analysisQueryKey(seek)).toEqual(analysisQueryKey(base))
    expect(windowRequestToken(seek)).toEqual(windowRequestToken(resolved))
    expect(windowRequestToken({ ...base, anchorIndex: 0 })).not.toEqual(windowRequestToken(base))
  })

  it('seeks once by score, then refreshes by image without changing the window identity', () => {
    const initial: BrowseQueryOptions = {
      path: '/shots',
      recursive: true,
      filters: { and: [] },
      sort: { kind: 'metric', key: 'score', dir: 'desc' },
      anchorValue: 0,
    }
    const resolved = { ...initial, anchorPath: '/shots/closest.jpg' }
    expect(buildBrowseQueryRequest(initial).anchor_value).toBe(0)
    expect(buildBrowseQueryRequest(resolved).anchor_value).toBeUndefined()
    expect(buildBrowseQueryRequest(resolved).anchor_path).toBe(resolved.anchorPath)
    expect(windowRequestToken(initial, 0)).toEqual(windowRequestToken(resolved, 0))
    expect(windowRequestToken(initial, 0)).not.toEqual(windowRequestToken({ ...initial, anchorValue: 1 }, 0))
    expect(analysisQueryKey(initial)).toEqual(analysisQueryKey({ ...initial, anchorValue: 1 }))
    for (const page of [1000, { before: 520 }]) {
      expect(buildBrowseQueryRequest(initial, page).anchor_value).toBeUndefined()
      expect(buildBrowseQueryRequest(resolved, page).anchor_path).toBeUndefined()
    }
  })

  it('includes valid derived metrics in browse-query request bodies', () => {
    const request = buildBrowseQueryRequest({
      path: '/shots',
      recursive: true,
      filters: { and: [] },
      sort: { kind: 'metric', key: '@derived/rubric_1', dir: 'desc' },
      derivedMetric: {
        version: 1,
        id: 'rubric_1',
        name: 'Rubric score',
        intercept: 0,
        numericTerms: [{ key: 'q1', weight: 1, missing: 'invalid', zNormalize: false }],
        categoricalTerms: [{ key: 'dataset_from', value: 'gt', weight: 3 }],
      },
    })

    expect(request.derived_metric).toEqual({
      version: 1,
      id: 'rubric_1',
      name: 'Rubric score',
      intercept: 0,
      numericTerms: [{ key: 'q1', weight: 1, missing: 'invalid', zNormalize: false }],
      categoricalTerms: [{ key: 'dataset_from', value: 'gt', weight: 3 }],
    })
  })

  it('keys analysis queries by semantic request variables only', () => {
    const base: BrowseQueryOptions = {
      path: '/shots',
      recursive: true,
      filters: { and: [] },
      sort: { kind: 'builtin', key: 'added', dir: 'desc' },
      textQuery: '',
      randomSeed: 1,
    }

    const key = (overrides: Partial<BrowseQueryOptions> = {}) => (
      JSON.stringify(analysisQueryKey({ ...base, ...overrides }))
    )

    expect(key({ path: '/other' })).not.toBe(key())
    expect(key({ filters: { and: [{ categoricalIn: { key: 'source', values: ['target'] } }] } })).not.toBe(key())
    expect(key({ sort: { kind: 'builtin', key: 'name', dir: 'asc' } })).not.toBe(key())
    expect(key({ textQuery: 'cat' })).not.toBe(key())
    expect(key({ randomSeed: 2 })).toBe(key())
    expect(key({ sort: { kind: 'builtin', key: 'random', dir: 'asc' }, randomSeed: 2 })).not.toBe(
      key({ sort: { kind: 'builtin', key: 'random', dir: 'asc' } }),
    )
    expect(key({
      derivedMetric: {
        version: 1,
        id: 'rubric_1',
        name: 'Rubric score',
        intercept: 0,
        numericTerms: [{ key: 'q1', weight: 1, missing: 'invalid', zNormalize: false }],
        categoricalTerms: [],
      },
    })).not.toBe(key())
    expect(key({ unsupportedToken: 'derived-filter' })).not.toBe(key())
    expect(key({ unsupportedToken: ' derived-filter ' })).toBe(key({ unsupportedToken: 'derived-filter' }))
    expect(key({ projection: { metric_keys: ['score'], categorical_keys: [] } })).toBe(key())
    expect(key({ facetFields: { metric_keys: ['score'], categorical_keys: [] } })).toBe(key())
    expect(key({ filters: { and: [{ starsIn: { values: [] } }] } })).toBe(key())
  })

  it('normalizes facet fields without changing analysis identity', () => {
    const base: BrowseQueryOptions = {
      path: '/shots',
      filters: { and: [] },
      sort: { kind: 'builtin', key: 'added', dir: 'desc' },
    }
    const request = buildBrowseQueryRequest({
      ...base,
      facetFields: {
        metric_keys: [' q2 ', 'q1', 'q1'],
        categorical_keys: ['split'],
      },
    })

    expect(request.facet_fields).toEqual({
      metric_keys: ['q1', 'q2'],
      categorical_keys: ['split'],
    })
    const facetFields = request.facet_fields ?? undefined
    expect(facetFields).toBeDefined()
    expect(analysisQueryKey({ ...base, facetFields })).toEqual(
      analysisQueryKey(base),
    )
    expect(folderFacetsQueryKey({ ...base, facetFields })).not.toEqual(
      folderFacetsQueryKey(base),
    )
  })

  it('keys the histogram scale by batch without starting a new gallery analysis', () => {
    const base: BrowseQueryOptions = {
      path: '/runs',
      filters: { and: [{ metricRange: { key: 'score3', max: 1 } }] },
      sort: { kind: 'builtin', key: 'added', dir: 'desc' },
    }
    const keys = Array.from({ length: 25 }, (_, index) => `score${index}`)
    const fields = {
      metric_keys: keys,
      categorical_keys: [],
      histogram_domains: Object.fromEntries([...keys, 'other'].map(key => [key, { min: -2, max: 7 }])),
    }
    const batches = facetFieldBatches(fields)
    expect(batches).toHaveLength(2)
    for (const batch of batches) {
      expect(Object.keys(batch?.histogram_domains ?? {})).toEqual(batch?.metric_keys)
    }
    const scaled = { ...base, facetFields: fields }
    const unscaled = { ...base, facetFields: { ...fields, histogram_domains: undefined } }
    expect(analysisQueryKey(scaled)).toEqual(analysisQueryKey(unscaled))
    expect(folderFacetsQueryKey(scaled)).not.toEqual(folderFacetsQueryKey(unscaled))
    expect(buildBrowseQueryRequest(scaled).facet_fields?.histogram_domains?.score3).toEqual({ min: -2, max: 7 })
  })

  it('caches separate histogram scales for a literal __proto__ column', () => {
    const client = new QueryClient()
    const key = (max: number) => folderFacetsQueryKey({
      path: '/runs',
      filters: { and: [] },
      sort: { kind: 'builtin', key: 'added', dir: 'desc' },
      facetFields: {
        metric_keys: ['__proto__'], categorical_keys: [],
        histogram_domains: { ['__proto__']: { min: 0, max } },
      },
    })
    client.setQueryData(key(1), 'unit')
    client.setQueryData(key(2), 'double')
    expect(client.getQueryData(key(1))).toBe('unit')
    client.clear()
  })

  it('splits and merges facet batches at the 24-field boundary', () => {
    const batches = facetFieldBatches({
      metric_keys: Array.from({ length: 30 }, (_, index) => `q${index}`),
      categorical_keys: ['split'],
    })
    expect(batches).toHaveLength(2)
    expect(batches.map((batch) => (
      (batch?.metric_keys.length ?? 0) + (batch?.categorical_keys.length ?? 0)
    ))).toEqual([24, 7])

    const payload = (metricKey: string, categoricalKey?: string) => ({
      version: 1 as const,
      path: '/shots',
      generated_at: 'test',
      total_items: 2,
      metric_keys: [metricKey],
      categorical_keys: categoricalKey ? [categoricalKey] : [],
      metrics: { [metricKey]: { categories: [] } },
      categoricals: categoricalKey
        ? { [categoricalKey]: { values: [{ value: 'train', population_count: 2 }] } }
        : {},
      dependency_manifest: {
        fields: [],
        metric_keys: [metricKey],
        categorical_keys: categoricalKey ? [categoricalKey] : [],
        unknown: false,
      },
    })
    const merged = mergeBrowseFacetPayloads([payload('q1'), payload('q2', 'split')])

    expect(merged?.metric_keys).toEqual(['q1', 'q2'])
    expect(merged?.categorical_keys).toEqual(['split'])
    expect(Object.keys(merged?.metrics ?? {})).toEqual(['q1', 'q2'])
    expect(merged?.categoricals.split.values).toHaveLength(1)

    const literal = mergeBrowseFacetPayloads([payload('__proto__'), payload('constructor', '__proto__')])
    expect(Object.keys(literal?.metrics ?? {})).toEqual(['__proto__', 'constructor'])
    expect(Object.keys(literal?.categoricals ?? {})).toEqual(['__proto__'])
  })

  it('tracks facet readiness per requested batch without retaining cross-field data', () => {
    const batches = [
      { metric_keys: ['q1', '__proto__'], categorical_keys: ['source'] },
      { metric_keys: ['q2'], categorical_keys: ['group'] },
      { metric_keys: ['q3'], categorical_keys: [] },
    ]

    expect(buildFacetFieldQueryStates(batches, [
      { data: { version: 1 } },
      {},
      { isError: true },
    ])).toEqual({
      metrics: { q1: 'settled', ['__proto__']: 'settled', q2: 'pending', q3: 'error' },
      categoricals: { source: 'settled', group: 'pending' },
    })
  })

  it('shares the first chart read, then requests only changed fields and isolates failures', async () => {
    const client = new QueryClient()
    const pair = { metric_keys: ['quality'], categorical_keys: ['scene'] }
    const options: BrowseQueryOptions = {
      path: '/run', generationToken: '1', filters: { and: [] },
      sort: { kind: 'builtin', key: 'added', dir: 'desc' }, facetFields: pair,
    }
    const first = planFacetBatches(client, options, [])
    const target = { ...options, facetFields: { ...pair, metric_keys: ['detail'] } }
    const cold = planFacetBatches(client, target, [])
    expect(first).toHaveLength(1)
    expect(planFacetBatches(client, target, first)).toEqual(cold)
    const queryKey = folderFacetsQueryKey(options)
    client.setQueryData(queryKey, {
      metrics: { quality: { categories: [] } },
      categoricals: { scene: { values: [{ value: 'day', population_count: 5 }] } },
    })
    const next = planFacetBatches(client, target, first)
    expect(next.map(batch => batch.source)).toEqual([pair, { metric_keys: ['detail'], categorical_keys: [] }])
    expect(planFacetBatches(client, options, next)).toEqual(first)
    expect(buildFacetFieldQueryStates(next.map(batch => batch.fields), [{ data: {} }, { isError: true }]))
      .toEqual({ metrics: { detail: 'error' }, categoricals: { scene: 'settled' } })
    const opening = ['quality', ...Array.from({ length: 23 }, (_, index) => 'score' + index)].sort()
    const expanded = planFacetBatches(client, { ...options, facetFields: { ...pair, metric_keys: opening } }, first)
    expect(expanded.map(batch => batch.source)).toEqual([pair, { metric_keys: opening, categorical_keys: [] }])
    expect(expanded[0].fields).toEqual({ metric_keys: [], categorical_keys: ['scene'] })
    const both = { metric_keys: [], categorical_keys: ['scene', 'split'] }
    const categories = planFacetBatches(client, {
      ...options, facetFields: { ...pair, categorical_keys: both.categorical_keys },
    }, first)
    client.setQueryData(folderFacetsQueryKey({ ...options, facetFields: both }), {
      metrics: {}, categoricals: { scene: { values: [] }, split: { values: [] } },
    })
    const changed = planFacetBatches(client, {
      ...target, facetFields: { ...both, metric_keys: ['detail'] },
    }, categories)
    expect(changed.map(batch => batch.source)).toEqual([both, { metric_keys: ['detail'], categorical_keys: [] }])
    expect(planFacetBatches(client, { ...target, generationToken: '2' }, first)).toEqual(cold)
    expect(planFacetBatches(client, { ...target, textQuery: 'night' }, first)).toEqual(cold)
    await client.invalidateQueries({ queryKey })
    expect(planFacetBatches(client, target, first)).toEqual(cold)
    client.clear()
  })

  it('requires the same histogram scale and a verified response for the unchanged numeric field', () => {
    const client = new QueryClient()
    const fields = {
      metric_keys: ['score'], categorical_keys: ['scene'],
      histogram_domains: { score: { min: -1, max: 1 } },
    }
    const options: BrowseQueryOptions = {
      path: '/run', filters: { and: [{ metricRange: { key: 'score', min: 0 } }] },
      sort: { kind: 'builtin', key: 'added', dir: 'desc' }, facetFields: fields,
    }
    const first = planFacetBatches(client, options, [])
    const changed = { ...fields, categorical_keys: ['split'] }
    const target = { ...options, facetFields: changed }
    const queryKey = folderFacetsQueryKey(options)
    client.setQueryData(queryKey, { metrics: {}, categoricals: {} })
    expect(planFacetBatches(client, target, first)).toEqual(planFacetBatches(client, target, []))
    client.setQueryData(queryKey, { metrics: { score: { categories: [] } }, categoricals: {} })
    const next = planFacetBatches(client, target, first)
    expect(next.map(batch => batch.source)).toEqual([fields, { metric_keys: [], categorical_keys: ['split'] }])
    const unscaled = { ...target, facetFields: { ...changed, histogram_domains: undefined } }
    expect(planFacetBatches(client, unscaled, first)).toEqual(planFacetBatches(client, unscaled, []))
    const unfiltered = { ...target, filters: { and: [] } }
    expect(planFacetBatches(client, unfiltered, first)).toEqual(planFacetBatches(client, unfiltered, []))
    client.clear()
  })

  it('marks retrying fields pending while preserving settled values after a failed refresh', () => {
    const batches = [
      { metric_keys: ['q1'], categorical_keys: [] },
      { metric_keys: [], categorical_keys: ['group'] },
    ]

    expect(buildFacetFieldQueryStates(batches, [
      { isError: true, isFetching: true },
      { isError: true, data: { version: 1 } },
    ])).toEqual({
      metrics: { q1: 'pending' },
      categoricals: { group: 'settled' },
    })
  })

  it('normalizes unsupported metric intent in browse-query request bodies', () => {
    const request = buildBrowseQueryRequest({
      path: '/shots',
      recursive: true,
      filters: { and: [] },
      sort: { kind: 'builtin', key: 'added', dir: 'desc' },
      unsupportedToken: ' derived   filter ',
    })

    expect(request.unsupported_metric_intent).toBe('derived filter')
  })

  it('keeps window request tokens separate from analysis query identity', () => {
    const base: BrowseQueryOptions = {
      path: '/shots',
      recursive: true,
      filters: { and: [] },
      sort: { kind: 'builtin', key: 'added', dir: 'desc' },
      textQuery: 'cat',
      randomSeed: 1,
    }

    const analysis = JSON.stringify(analysisQueryKey(base))
    expect(JSON.stringify(analysisQueryKey({ ...base, limit: 20 }))).toBe(analysis)
    expect(JSON.stringify(windowRequestToken(base, 0))).not.toBe(JSON.stringify(windowRequestToken(base, 20)))
    expect(JSON.stringify(windowRequestToken(base, 0))).not.toBe(JSON.stringify(windowRequestToken({ ...base, limit: 20 }, 0)))
    expect(JSON.stringify(windowRequestToken(base, 0))).not.toBe(JSON.stringify(windowRequestToken(base, 0, 'gen-2')))
    expect(JSON.stringify(browseQueryKey({ ...base, generationToken: 'gen-2' }))).toBe(
      JSON.stringify(windowRequestToken(base, 0, 'gen-2')),
    )
    expect(JSON.stringify(windowRequestToken(base, 0))).not.toBe(JSON.stringify(windowRequestToken({
      ...base,
      projection: { metric_keys: ['score'], categorical_keys: [] },
    }, 0)))
    expect(JSON.stringify(browseQueryKey(base))).toBe(JSON.stringify(windowRequestToken(base, 0)))
    expect(JSON.stringify(folderFacetsQueryKey(base))).toBe(JSON.stringify([
      'folder-facets',
      analysisQueryKey(base),
      null,
      null,
    ]))
    expect(folderFacetsQueryKey({ ...base, generationToken: 'gen-2' })).not.toEqual(
      folderFacetsQueryKey(base),
    )
  })

  it('keeps the loaded page span only when adding fields to the same browse window', () => {
    const client = new QueryClient()
    const options: BrowseQueryOptions = {
      path: '/set',
      recursive: true,
      filters: { and: [] },
      sort: { kind: 'builtin', key: 'added', dir: 'desc' },
      generationToken: 'session-1',
    }
    const window = { pageParams: [0, 1000], pages: [{ offset: 0 }, { offset: 1000 }] }
    client.setQueryData(browseQueryKey(options), window)
    const projected = { ...options, projection: { metric_keys: ['composition'], categorical_keys: [] } }
    const seed = (overrides: Partial<BrowseQueryOptions>) => projectedWindowSeed(
      client, browseQueryKey({ ...projected, ...overrides }),
    )
    expect(seed({})).toEqual(window)
    expect(seed({ path: '/other' })).toBeUndefined()
    expect(seed({ textQuery: 'landscape' })).toBeUndefined()
    expect(seed({ generationToken: 'session-2' })).toBeUndefined()
    expect(seed({ anchorPath: '/set/test.jpg' })).toBeUndefined()
    expect(seed({ limit: 100 })).toBeUndefined()
    client.getQueryCache().find({ queryKey: browseQueryKey(options) })!.invalidate()
    expect(seed({})).toBeUndefined()
    client.clear()
  })

  it('increments semantic revisions independently from pagination and projection', () => {
    const base: BrowseQueryOptions = {
      path: '/shots',
      recursive: true,
      filters: { and: [] },
      sort: { kind: 'builtin', key: 'added', dir: 'desc' },
      textQuery: '',
    }
    const firstKey = analysisQueryKey(base)
    const first = semanticQueryRevision(firstKey)

    expect(semanticQueryRevision(analysisQueryKey({ ...base, limit: 20 }))).toBe(first)
    expect(semanticQueryRevision(analysisQueryKey({ ...base, textQuery: 'cat' }))).toBe(first + 1)
    expect(semanticQueryRevision(firstKey)).toBe(first + 2)
  })

  it('tracks semantic revisions independently for browse and population analyses', () => {
    const base: BrowseQueryOptions = {
      path: '/shots',
      filters: { and: [] },
      sort: { kind: 'builtin', key: 'added', dir: 'desc' },
    }
    const browseRevision = semanticQueryRevision(analysisQueryKey(base))
    const populationRevision = semanticQueryRevision(
      analysisQueryKey({ ...base, textQuery: 'population' }),
      'metrics-population',
    )

    expect(semanticQueryRevision(analysisQueryKey(base))).toBe(browseRevision)
    expect(semanticQueryRevision(
      analysisQueryKey({ ...base, textQuery: 'population' }),
      'metrics-population',
    )).toBe(populationRevision)
    expect(semanticQueryRevision(
      analysisQueryKey({ ...base, textQuery: 'next' }),
      'metrics-population',
    )).toBe(populationRevision + 1)
    expect(semanticQueryRevision(analysisQueryKey(base))).toBe(browseRevision)
  })

  it('retains only the active plus two recent query variants for one path', () => {
    const queryClient = new QueryClient()
    const keys = Array.from({ length: 50 }, (_, index) => [
      'folder-query',
      ['analysis-query', '/shots', 'recursive', { and: [] }, { index }],
      0,
      1000,
      JSON.stringify({ metric_keys: [`metric_${index}`], categorical_keys: [] }),
      null,
    ] as const)
    for (const key of keys) queryClient.setQueryData(key, { item_paths: [] })

    pruneBrowseQueryVariants(queryClient, '/shots', keys[49])

    const retained = queryClient.getQueryCache().findAll({ queryKey: ['folder-query'] })
    expect(retained).toHaveLength(3)
    expect(queryClient.getQueryData(keys[49])).toBeDefined()
  })

  it('keeps the visible pages inside the same limit after repeated cancellations', () => {
    const client = new QueryClient()
    const keys = Array.from({ length: 6 }, (_, revision) => [
      'folder-query', ['analysis-query', '/shots'], 0, 1000, '{}', null, String(revision),
    ] as const)
    keys.forEach((key, index) => client.setQueryData(key, { pages: [] }, { updatedAt: index + 1 }))
    pruneBrowseQueryVariants(client, '/shots', keys[4], JSON.stringify(keys[0]))
    expect(keys.filter(key => client.getQueryData(key))).toEqual([keys[0], keys[4], keys[5]])
  })

  it('starts a reloaded tab above its prior in-memory revision without another storage key', () => {
    const options: BrowseQueryOptions = {
      path: '/shots',
      filters: { and: [] },
      sort: { kind: 'builtin', key: 'added', dir: 'desc' },
    }
    vi.spyOn(Date, 'now').mockReturnValue(100)
    resetSemanticQueryRevisionForTests()
    const beforeReload = semanticQueryRevision(analysisQueryKey(options))
    vi.spyOn(Date, 'now').mockReturnValue(101)
    resetSemanticQueryRevisionForTests()

    expect(semanticQueryRevision(analysisQueryKey(options))).toBeGreaterThan(beforeReload)
  })

  it.each(['applied', 'unavailable'])('distinguishes sparse projected values from %s scores', async status => {
    const score = '@derived/score_v1'
    const raw = '__proto__'
    const body = buildBrowseQueryRequest({
      path: '/shots',
      filters: { and: [] },
      sort: { kind: 'metric', key: raw, dir: 'desc' },
      projection: { metric_keys: [raw, score], categorical_keys: [] },
    })
    const page = {
      items: [{ path: '/empty' }, { path: '/zero', metrics: { [raw]: 0, [score]: 0 } }],
      metric_keys: [raw, score],
      derived_metric_status: { key: score, status },
    }
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(page)))
    const [empty, zero] = (await api.queryFolder(body)).items
    expect(empty.metrics?.[raw]).toBeNull()
    expect(empty.metrics?.[score]).toBe(status === 'applied' ? null : undefined)
    expect(zero.metrics).toEqual({ [raw]: 0, [score]: 0 })
  })

  it('uses separate analysis identities with explicit semantic revisions', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({
        path: '/shots',
        generated_at: 'test',
        generation_token: 'gen',
        order_token: 'order',
        request_token: 'req',
        analysis_query_key: 'analysis',
        scope_total: 0,
        filtered_total: 0,
        offset: 0,
        limit: 10,
        items: [],
        folders: [],
        metric_keys: [],
        categorical_keys: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    )
    const body = buildBrowseQueryRequest({
      path: '/shots',
      filters: { and: [] },
      sort: { kind: 'builtin', key: 'added', dir: 'desc' },
      limit: 10,
    })

    await api.queryFolder(body, { queryRevision: 7 })
    await api.queryFolderFacets(body, { queryRevision: 7 })
    await api.queryFolderFacets(body, {
      queryRevision: 9,
      analysisChannel: 'metrics-population',
    })

    const firstHeaders = new Headers(fetchSpy.mock.calls[0][1]?.headers)
    const secondHeaders = new Headers(fetchSpy.mock.calls[1][1]?.headers)
    const populationHeaders = new Headers(fetchSpy.mock.calls[2][1]?.headers)
    expect(firstHeaders.get('X-Lenslet-Query-Revision')).toBe('7')
    expect(secondHeaders.get('X-Lenslet-Query-Revision')).toBe('7')
    expect(firstHeaders.get('X-Lenslet-Client-Session')).toBeTruthy()
    expect(secondHeaders.get('X-Lenslet-Client-Session')).toBe(
      firstHeaders.get('X-Lenslet-Client-Session'),
    )
    expect(populationHeaders.get('X-Lenslet-Client-Session')).toBe(
      `${firstHeaders.get('X-Lenslet-Client-Session')}:metrics-population`,
    )
    expect(populationHeaders.get('X-Lenslet-Query-Revision')).toBe('9')
  })

  it('posts browse-query requests with abortable folder request budget coverage', async () => {
    resetBrowseRequestBudgetForTests()
    const controller = new AbortController()
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => (
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal as AbortSignal
        expect(signal).toBeInstanceOf(AbortSignal)
        signal.addEventListener('abort', () => {
          const error = new Error('aborted')
          error.name = 'AbortError'
          reject(error)
        })
      })
    ))

    const body = buildBrowseQueryRequest({
      path: '/shots',
      recursive: true,
      filters: { and: [] },
      sort: { kind: 'builtin', key: 'added', dir: 'desc' },
      textQuery: 'cat',
      randomSeed: 7,
    })
    const promise = api.queryFolder(body, { signal: controller.signal })

    expect(getBrowseRequestBudgetSnapshot().inflight.folders).toBe(1)
    const [url, init] = fetchSpy.mock.calls[0]
    expect(new URL(String(url), 'http://localhost').pathname).toBe('/folders/query')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual(body)

    controller.abort()
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    expect(getBrowseRequestBudgetSnapshot().inflight.folders).toBe(0)
  })

  it('dequeues browse-query requests when their caller aborts before a budget slot opens', async () => {
    resetBrowseRequestBudgetForTests()
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => (
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal as AbortSignal
        signal.addEventListener('abort', () => {
          const error = new Error('aborted')
          error.name = 'AbortError'
          reject(error)
        })
      })
    ))
    const body = buildBrowseQueryRequest({
      path: '/shots',
      recursive: true,
      filters: { and: [] },
      sort: { kind: 'builtin', key: 'added', dir: 'desc' },
    })
    const first = api.queryFolder(body).catch(() => undefined)
    const second = api.queryFolder({ ...body, offset: 1 }).catch(() => undefined)
    const queuedController = new AbortController()
    const queued = api.queryFolder({ ...body, offset: 2 }, { signal: queuedController.signal })

    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(getBrowseRequestBudgetSnapshot().inflight.folders).toBe(2)
    expect(getBrowseRequestBudgetSnapshot().queued.folders).toBe(1)

    queuedController.abort()
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' })
    expect(getBrowseRequestBudgetSnapshot().queued.folders).toBe(0)
    expect(fetchSpy).toHaveBeenCalledTimes(2)

    cancelBrowseRequests(['folders'])
    await Promise.all([first, second])
  })

  it('separates recursive cache keys from non-recursive', () => {
    expect(folderQueryKey('/shots', { recursive: true })).toEqual([
      'folder',
      '/shots',
      'recursive',
      0,
      null,
      'items',
    ])
    expect(folderQueryKey('/shots', { recursive: false })).toEqual(['folder', '/shots'])
    expect(folderQueryKey('/shots', { countOnly: true })).toEqual(['folder', '/shots', 'count'])
  })

  it('retains folder and count cache keys when a branch stops fetching', () => {
    const folder = folderQueryOptions('/shots', false, { recursive: true, enabled: false })
    const count = folderCountQueryOptions('/shots', false, { enabled: false })
    expect(folder.queryKey).toEqual(['folder', '/shots', 'recursive', 0, null, 'items'])
    expect(count.queryKey).toEqual(['folder-count', '/shots'])
    expect(folder.enabled).toBe(false)
    expect(count.enabled).toBe(false)
  })

  it('retains only current/root recursive queries', () => {
    expect(shouldRetainRecursiveFolderQuery(['folder', '/shots', 'recursive'], '/shots')).toBe(true)
    expect(shouldRetainRecursiveFolderQuery(['folder', '/', 'recursive'], '/shots')).toBe(true)
    expect(shouldRetainRecursiveFolderQuery(['folder', '/other', 'recursive'], '/shots')).toBe(false)
    expect(shouldRetainRecursiveFolderQuery(['folder', '/', 'recursive'], '/shots', false)).toBe(false)
  })

  it('removes only stale recursive folder queries', () => {
    expect(shouldRemoveRecursiveFolderQuery(['folder', '/shots', 'recursive'], '/shots')).toBe(false)
    expect(shouldRemoveRecursiveFolderQuery(['folder', '/other', 'recursive'], '/shots')).toBe(true)
    expect(shouldRemoveRecursiveFolderQuery(['folder', '/shots'], '/shots')).toBe(false)
    expect(shouldRemoveRecursiveFolderQuery(['search', '/shots'], '/shots')).toBe(false)
    expect(shouldRemoveRecursiveFolderQuery('folder', '/shots')).toBe(false)
  })
})
