import { describe, expect, it, vi } from 'vitest'
import type { FilterAST } from '../../../lib/types'
import { makeItem } from '../../../lib/__tests__/fixtures'
import { applyFilterAst, getMetricRangeFilter, normalizeFilterAst } from '../../../features/browse/model/filters'
import { readSharedViewStateFromSearch } from '../../routing/viewStateUrl'
import { buildFilterChips } from '../filterChips'

function trackUpdates(current: FilterAST) {
  const changes: FilterAST[] = []
  function update(change: (filters: FilterAST) => FilterAST) {
    current = change(current)
    changes.push(current)
  }
  return { update, changes }
}

describe('filterChips', () => {
  it('removes individual conditions from a shared view that repeats a field', () => {
    const min = 0.10000000000000002
    const max = 0.10000000000000009
    const and = [
      { metricRange: { key: 'score', min } },
      { nameContains: { value: 'train' } },
      { metricRange: { key: 'score', max } },
      { nameContains: { value: '-v2' } },
    ]
    const search = new URLSearchParams({ filters: JSON.stringify({ and }) })
    const { filters } = readSharedViewStateFromSearch(search.toString()).viewState
    const { update, changes } = trackUpdates(filters)
    const chips = buildFilterChips(filters, update)
    expect(new Set(chips.map(chip => chip.id)).size).toBe(4)
    expect([chips[0].summary, chips[2].summary]).toMatchObject([
      { bounds: [String(min)], approximate: false },
      { bounds: [String(max)], approximate: false },
    ])
    expect(getMetricRangeFilter(filters, 'score')).toMatchObject({ min, max })
    chips[0].onRemove()
    chips[3].onRemove()
    expect(changes).toEqual([{ and: and.slice(1) }, { and: and.slice(1, 3) }])
    expect(getMetricRangeFilter(changes[1], 'score')).toMatchObject({ max })
    const rows = [0.1, min, max, 0.1000000000000001].map((score, i) =>
      makeItem(`/train-v2-${i}.jpg`, { metrics: { score } }),
    )
    rows.push(makeItem('/train-v3.jpg', { metrics: { score: min } }))
    expect([filters, ...changes].map(ast => applyFilterAst(rows, ast).length)).toEqual([2, 3, 4])
    // The remaining button must clear the surviving bound on the next press.
    const remaining = buildFilterChips(changes[1], update)
    remaining[1].onRemove()
    expect(changes[2].and).toEqual([and[1]])
  })

  it('keeps the same button through a blur commit between pointer down and click', () => {
    const range = (min: number) => ({ metricRange: { key: 'score', min } })
    const other = { nameContains: { value: 'train' } }
    const latest = { and: [range(0.16), other] }
    const { update, changes } = trackUpdates(latest)
    const initial = buildFilterChips({ and: [other, range(0.15)] }, update)
    const edited = buildFilterChips(latest, update)
    expect(edited.map(chip => chip.id)).toEqual([initial[1].id, initial[0].id])
    edited[0].onRemove()
    expect(changes[0].and).toEqual([other])
  })

  it('does not remove an identical sibling on a second press before the next render', () => {
    const clause = { metricRange: { key: 'score', min: 0 } }
    const filters = normalizeFilterAst({ and: [clause, clause, { metricMissing: { key: 'score' } }] })!
    const { update, changes } = trackUpdates(filters)
    const [first, second, missing] = buildFilterChips(filters, update)
    expect(first.id).not.toBe(second.id)
    first.onRemove()
    first.onRemove()
    second.onRemove()
    missing.onRemove()
    expect(changes.map(state => state.and.length)).toEqual([2, 2, 1, 0])
    expect(changes[0].and[0]).toBe(filters.and[1])
    const rows = [makeItem('/zero.jpg', { metrics: { score: 0 } }), makeItem('/missing.jpg')]
    expect(changes.map(ast => applyFilterAst(rows, ast))).toEqual([[], [], [rows[1]], rows])
  })

  it('keeps measured zeros distinct from blank criteria in a saved filter', () => {
    const filters = normalizeFilterAst({ and: [
      { metricRange: { key: ' loss ', min: 0 } },
      { metricRange: { key: ' ', max: 0 } },
      { widthCompare: { op: '<', value: '' } },
      { heightCompare: { op: '>', value: '0' } },
      { starsIn: { values: [' ', '3'] } },
    ] })!
    expect(filters.and).toEqual([
      { metricRange: { key: 'loss', min: 0 } },
      { heightCompare: { op: '>', value: 0 } },
      { starsIn: { values: [3] } },
    ])
    expect(buildFilterChips(filters, vi.fn()).map(chip => chip.label)).toEqual([
      'loss >= 0', 'Height > 0', '3 stars',
    ])
  })

  it('names a missing score and clears an unavailable source by its original key', () => {
    const filters = { and: ['@derived/q', 'removed'].map(key => ({ metricMissing: { key } })) }
    // A range can replace the missing filter before the chip disappears.
    const latest = { and: [{ metricRange: { key: '@derived/q', min: 0 } }, filters.and[1]] }
    const { update, changes } = trackUpdates(latest)
    const chips = buildFilterChips(filters, update, {
      metricDisplayNames: { '@derived/q': 'Quality' },
      unavailableMetricKeys: ['removed'],
    })
    expect(chips.map(chip => chip.label)).toEqual(['Quality missing', 'removed missing (unavailable)'])
    chips.forEach(chip => chip.onRemove())
    expect(changes).toEqual([{ and: [filters.and[1]] }, { and: [] }])
  })

  it('builds labels and clear handlers for all supported clause types', () => {
    const filters: FilterAST = {
      and: [
        { starsIn: { values: [3, 1] } },
        { starsNotIn: { values: [4, 0] } },
        { nameContains: { value: '  cat  ' } },
        { nameNotContains: { value: 'dog' } },
        { notesContains: { value: 'bright' } },
        { notesNotContains: { value: 'blur' } },
        { urlContains: { value: 'cdn' } },
        { urlNotContains: { value: 'tmp' } },
        { dateRange: { from: '2025-01-01', to: '2025-01-31' } },
        { widthCompare: { op: '>=', value: 640 } },
        { heightCompare: { op: '<', value: 800 } },
        { metricRange: { key: 'aesthetic', min: 0.1, max: 0.9 } },
        { categoricalIn: { key: 'l0r_viewpoint_family', values: ['frontal', 'profile', 'back_view', 'mixed'] } },
      ],
    }
    // Preserve newer edits to categories and metrics that share a name.
    const latest = { and: [
      ...filters.and,
      { metricMissing: { key: 'l0r_viewpoint_family' } },
      { categoricalIn: { key: 'aesthetic', values: ['new'] } },
    ] }
    const { update, changes } = trackUpdates(latest)
    const chips = buildFilterChips(filters, update)

    expect(chips.map(chip => chip.label)).toEqual([
      '1 or 3 stars',
      'Exclude 4 stars or unrated',
      'Filename contains “cat”',
      'Filename excludes “dog”',
      'Notes contain “bright”',
      'Notes exclude “blur”',
      'URL contains “cdn”',
      'URL excludes “tmp”',
      'Date 2025-01-01 to 2025-01-31',
      'Width >= 640',
      'Height < 800',
      'aesthetic 0.1–0.9',
      'l0r_viewpoint_family is frontal, profile, back_view, mixed',
    ])

    for (const chip of chips) chip.onRemove()

    expect(changes).toEqual(filters.and.map((_, index) => ({ and: latest.and.slice(index + 1) })))
  })

  it('skips empty star/text/date clauses', () => {
    const filters: FilterAST = {
      and: [
        { starsIn: { values: [] } },
        { starsNotIn: { values: [] } },
        { nameContains: { value: '   ' } },
        { nameNotContains: { value: '' } },
        { notesContains: { value: ' ' } },
        { notesNotContains: { value: '' } },
        { urlContains: { value: '' } },
        { urlNotContains: { value: '   ' } },
        { dateRange: {} },
      ],
    }

    expect(buildFilterChips(filters, vi.fn())).toEqual([])
  })

  it('keeps the original search term separate from the field and operator', () => {
    const chips = buildFilterChips({ and: [
      { nameNotContains: { value: '  version “03”  ' } },
      { notesContains: { value: 'needs review' } },
      { urlNotContains: { value: '/test/asset' } },
    ] }, vi.fn())
    expect(chips.map(chip => chip.summary)).toEqual([
      { field: 'Filename excludes', term: 'version “03”' },
      { field: 'Notes contain', term: 'needs review' },
      { field: 'URL excludes', term: '/test/asset' },
    ])
  })

  it('retains close thresholds and small nonzero values in the active filters', () => {
    const filters = { and: [
      { metricRange: { key: 'loss', min: 1e-8, max: 2e-8 } },
      { metricRange: { key: 'score', min: 0.24909, max: 0.24911 } },
      { metricRange: { key: 'run', min: 8, max: 8 } },
    ] }
    const chips = buildFilterChips(filters, vi.fn())
    expect(chips.map(chip => chip.label)).toEqual([
      'loss 1e-8–2e-8', 'score 0.24909–0.24911', 'run 8',
    ])
    expect(chips.map(chip => chip.summary)).toMatchObject([
      { bounds: ['1e-8', '2e-8'], approximate: false },
      { bounds: ['0.24909', '0.24911'], approximate: false },
      { bounds: ['8'], approximate: false },
    ])
  })

  it('marks approximated drag bounds while exposing both exact values for removal', () => {
    const metricRange = { key: 'composition', min: 0.16101816972392985, max: 0.6116995217445491 }
    const [chip] = buildFilterChips({ and: [{ metricRange }] }, vi.fn())
    expect(chip.label).toBe('composition 0.16101816972392985–0.6116995217445491')
    expect(chip.summary).toMatchObject({ field: 'composition', bounds: ['0.161', '0.612'], approximate: true })
  })

  it.each([[0.1520512, 0.1524499], [0.12345678, 0.12345679]])(
    'distinguishes repeated intervals starting at %s and %s',
    (first, second) => {
      const and = [first, second].map(min => ({ metricRange: { key: 'score', min, max: 0.56 } }))
      const chips = buildFilterChips({ and }, vi.fn())
      expect(chips.map(chip => chip.summary)).toMatchObject([
        { bounds: [String(first), '0.56'], approximate: false },
        { bounds: [String(second), '0.56'], approximate: false },
      ])
    },
  )

  it('names the inclusive comparator on one-sided thresholds, including zero', () => {
    const filters = { and: [
      { metricRange: { key: 'confidence', max: 0.3 } },
      { metricRange: { key: 'offset', min: 0 } },
    ] }
    const chips = buildFilterChips(filters, vi.fn())
    expect(chips.map(chip => chip.label)).toEqual(['confidence <= 0.3', 'offset >= 0'])
    expect(chips.map(chip => chip.summary)).toMatchObject([
      { bounds: ['0.3'], operator: '<=', approximate: false },
      { bounds: ['0'], operator: '>=', approximate: false },
    ])
  })

  it('keeps exact single thresholds behind compact bounds and equality labels', () => {
    const value = 1.123456789
    const [lower, equal] = buildFilterChips({ and: [
      { metricRange: { key: 'score', min: value } },
      { metricRange: { key: 'exact', min: value, max: value } },
    ] }, vi.fn())
    expect(lower.label).toBe('score >= 1.123456789')
    expect(lower.summary).toMatchObject({ bounds: ['1.12345679'], approximate: true, operator: '>=' })
    expect(equal.label).toBe('exact 1.123456789')
    expect(equal.summary).toMatchObject({ bounds: ['1.12345679'], approximate: true })
  })

  it.each([
    [0.1019915391993, 0.1019919011993],
    [1, 1 + Number.EPSILON],
    [Number.MIN_VALUE, 2 * Number.MIN_VALUE],
    [-Number.MAX_VALUE, Number.MAX_VALUE],
  ])('keeps distinct finite endpoints for %s to %s', (min, max) => {
    const [chip] = buildFilterChips({ and: [{ metricRange: { key: 'loss', min, max } }] }, vi.fn())
    const bounds = chip.summary && 'bounds' in chip.summary ? chip.summary.bounds : []
    const [lower, upper] = bounds.map(Number)
    expect(Number.isFinite(lower) && Number.isFinite(upper)).toBe(true)
    expect(lower).toBeLessThan(upper)
  })

  it('uses distinctive file suffixes for visible categories while keeping exact values accessible', () => {
    const values = ['/data/train/one.jpg', '/data/test/one.jpg', 'C:\\sets\\two.jpg', 'more']
    const categoricalIn = { key: 'alternate', values }
    const [chip] = buildFilterChips({ and: [{ categoricalIn }] }, vi.fn())
    expect(chip.summary).toMatchObject({ field: 'alternate', options: ['train/one.jpg', 'test/one.jpg'], more: 2 })
    expect(chip.label).toBe(`alternate is ${values.join(', ')}`)
  })

  it('leads repeated category previews with the difference and preserves exact ordered labels', () => {
    const and = ['review-2', 'review-3'].map(value => ({
      categoricalIn: { key: 'review_group', values: ['review-0', 'review-1', value] },
    }))
    const chips = buildFilterChips({ and }, vi.fn())
    expect(chips.map(chip => chip.summary)).toMatchObject([
      { options: ['review-2', 'review-0'], more: 1 },
      { options: ['review-3', 'review-0'], more: 1 },
    ])
    expect(chips.map(chip => chip.label)).toEqual([
      'review_group is review-0, review-1, review-2',
      'review_group is review-0, review-1, review-3',
    ])
  })

  it('distinguishes files across repeated conditions without expanding unrelated fields', () => {
    const and = [
      { categoricalIn: { key: 'source', values: ['/train/one.jpg'] } },
      { categoricalIn: { key: 'other', values: ['/data/one.jpg'] } },
      { categoricalIn: { key: 'source', values: ['/test/one.jpg'] } },
    ]
    expect(buildFilterChips({ and }, vi.fn()).map(chip => chip.summary)).toMatchObject([
      { options: ['train/one.jpg'] }, { options: ['one.jpg'] }, { options: ['test/one.jpg'] },
    ])
  })

  it('distinguishes Windows paths without repeating their directory names', () => {
    const values = ['C:\\sets\\one.jpg', 'C:\\sets\\two.jpg']
    const [chip] = buildFilterChips({ and: [{ categoricalIn: { key: 'source', values } }] }, vi.fn())
    expect(chip.summary).toMatchObject({ options: ['one.jpg', 'two.jpg'], more: 0 })
  })

  it('keeps non-file categories, including MIME types, literal', () => {
    const values = ['image/jpeg', 'front/back']
    const [chip] = buildFilterChips({ and: [{ categoricalIn: { key: 'class', values } }] }, vi.fn())
    expect(chip.summary).toMatchObject({ field: 'class', options: values, more: 0 })
  })

  it('preserves short entered thresholds, including the sign of a negative upper bound', () => {
    const metricRange = { key: 'offset', min: -0.9345, max: -0.0234 }
    const [chip] = buildFilterChips({ and: [{ metricRange }] }, vi.fn())
    expect(chip.label).toBe('offset -0.9345 to -0.0234')
    expect(chip.summary).toMatchObject({ bounds: ['-0.9345', '-0.0234'], approximate: false })
  })

  it('marks unavailable derived metric-range chips while preserving removal', () => {
    const filters: FilterAST = {
      and: [{ metricRange: { key: '@derived/rubric_1', min: 0, max: 1 } }],
    }
    const { update, changes } = trackUpdates(filters)
    const chips = buildFilterChips(filters, update, {
      unavailableMetricKeys: ['@derived/rubric_1'],
      metricDisplayNames: { '@derived/rubric_1': 'Rubric score' },
    })

    expect(chips.map(chip => chip.label)).toEqual([
      'Rubric score 0–1 (unavailable)',
    ])
    chips[0].onRemove()
    expect(changes).toEqual([{ and: [] }])
  })
})
