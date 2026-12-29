import { describe, expect, it, vi } from 'vitest'
import type { FilterAST } from '../../../lib/types'
import { buildFilterChips } from '../filterChips'

function createActions() {
  return {
    clearStarsIn: vi.fn(),
    clearStarsNotIn: vi.fn(),
    clearNameContains: vi.fn(),
    clearNameNotContains: vi.fn(),
    clearNotesContains: vi.fn(),
    clearNotesNotContains: vi.fn(),
    clearUrlContains: vi.fn(),
    clearUrlNotContains: vi.fn(),
    clearDateRange: vi.fn(),
    clearWidthCompare: vi.fn(),
    clearHeightCompare: vi.fn(),
    clearMetricRange: vi.fn(),
    clearCategoricalIn: vi.fn(),
  }
}

describe('filterChips', () => {
  it('names a missing score and clears an unavailable source by its original key', () => {
    const actions = createActions()
    const filters = { and: ['@derived/q', 'removed'].map(key => ({ metricMissing: { key } })) }
    const chips = buildFilterChips(filters, actions, {
      metricDisplayNames: { '@derived/q': 'Quality' },
      unavailableMetricKeys: ['removed'],
    })
    expect(chips.map(chip => chip.label)).toEqual(['Quality missing', 'removed missing (unavailable)'])
    chips.forEach(chip => chip.onRemove())
    expect(actions.clearMetricRange.mock.calls).toEqual([['@derived/q'], ['removed']])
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
    const actions = createActions()

    const chips = buildFilterChips(filters, actions)

    expect(chips.map((chip) => ({ id: chip.id, label: chip.label }))).toEqual([
      { id: 'stars-in', label: '1 or 3 stars' },
      { id: 'stars-not-in', label: 'Exclude 4 stars or unrated' },
      { id: 'name-contains', label: 'Filename contains “cat”' },
      { id: 'name-not-contains', label: 'Filename excludes “dog”' },
      { id: 'notes-contains', label: 'Notes contain “bright”' },
      { id: 'notes-not-contains', label: 'Notes exclude “blur”' },
      { id: 'url-contains', label: 'URL contains “cdn”' },
      { id: 'url-not-contains', label: 'URL excludes “tmp”' },
      { id: 'date-range', label: 'Date 2025-01-01 to 2025-01-31' },
      { id: 'width-compare', label: 'Width >= 640' },
      { id: 'height-compare', label: 'Height < 800' },
      { id: 'metric:aesthetic', label: 'aesthetic 0.1–0.9' },
      { id: 'categorical:l0r_viewpoint_family', label: 'l0r_viewpoint_family is frontal, profile, back_view, mixed' },
    ])

    for (const chip of chips) chip.onRemove()

    expect(actions.clearStarsIn).toHaveBeenCalledTimes(1)
    expect(actions.clearStarsNotIn).toHaveBeenCalledTimes(1)
    expect(actions.clearNameContains).toHaveBeenCalledTimes(1)
    expect(actions.clearNameNotContains).toHaveBeenCalledTimes(1)
    expect(actions.clearNotesContains).toHaveBeenCalledTimes(1)
    expect(actions.clearNotesNotContains).toHaveBeenCalledTimes(1)
    expect(actions.clearUrlContains).toHaveBeenCalledTimes(1)
    expect(actions.clearUrlNotContains).toHaveBeenCalledTimes(1)
    expect(actions.clearDateRange).toHaveBeenCalledTimes(1)
    expect(actions.clearWidthCompare).toHaveBeenCalledTimes(1)
    expect(actions.clearHeightCompare).toHaveBeenCalledTimes(1)
    expect(actions.clearMetricRange).toHaveBeenCalledTimes(1)
    expect(actions.clearMetricRange).toHaveBeenCalledWith('aesthetic')
    expect(actions.clearCategoricalIn).toHaveBeenCalledTimes(1)
    expect(actions.clearCategoricalIn).toHaveBeenCalledWith('l0r_viewpoint_family')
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

    expect(buildFilterChips(filters, createActions())).toEqual([])
  })

  it('keeps the original search term separate from the field and operator', () => {
    const chips = buildFilterChips({ and: [
      { nameNotContains: { value: '  version “03”  ' } },
      { notesContains: { value: 'needs review' } },
      { urlNotContains: { value: '/test/asset' } },
    ] }, createActions())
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
    const chips = buildFilterChips(filters, createActions())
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
    const [chip] = buildFilterChips({ and: [{ metricRange }] }, createActions())
    expect(chip.label).toBe('composition 0.16101816972392985–0.6116995217445491')
    expect(chip.summary).toMatchObject({ field: 'composition', bounds: ['0.161', '0.612'], approximate: true })
  })

  it('names the inclusive comparator on one-sided thresholds, including zero', () => {
    const filters = { and: [
      { metricRange: { key: 'confidence', max: 0.3 } },
      { metricRange: { key: 'offset', min: 0 } },
    ] }
    const chips = buildFilterChips(filters, createActions())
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
    ] }, createActions())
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
    const [chip] = buildFilterChips({ and: [{ metricRange: { key: 'loss', min, max } }] }, createActions())
    const bounds = chip.summary && 'bounds' in chip.summary ? chip.summary.bounds : []
    const [lower, upper] = bounds.map(Number)
    expect(Number.isFinite(lower) && Number.isFinite(upper)).toBe(true)
    expect(lower).toBeLessThan(upper)
  })

  it('uses distinctive file suffixes for visible categories while keeping exact values accessible', () => {
    const values = ['/data/train/one.jpg', '/data/test/one.jpg', 'C:\\sets\\two.jpg', 'more']
    const categoricalIn = { key: 'alternate', values }
    const [chip] = buildFilterChips({ and: [{ categoricalIn }] }, createActions())
    expect(chip.summary).toMatchObject({ field: 'alternate', options: ['train/one.jpg', 'test/one.jpg'], more: 2 })
    expect(chip.label).toBe(`alternate is ${values.join(', ')}`)
  })

  it('distinguishes Windows paths without repeating their directory names', () => {
    const values = ['C:\\sets\\one.jpg', 'C:\\sets\\two.jpg']
    const [chip] = buildFilterChips({ and: [{ categoricalIn: { key: 'source', values } }] }, createActions())
    expect(chip.summary).toMatchObject({ options: ['one.jpg', 'two.jpg'], more: 0 })
  })

  it('keeps non-file categories, including MIME types, literal', () => {
    const values = ['image/jpeg', 'front/back']
    const [chip] = buildFilterChips({ and: [{ categoricalIn: { key: 'class', values } }] }, createActions())
    expect(chip.summary).toMatchObject({ field: 'class', options: values, more: 0 })
  })

  it('preserves short entered thresholds, including the sign of a negative upper bound', () => {
    const metricRange = { key: 'offset', min: -0.9345, max: -0.0234 }
    const [chip] = buildFilterChips({ and: [{ metricRange }] }, createActions())
    expect(chip.label).toBe('offset -0.9345 to -0.0234')
    expect(chip.summary).toMatchObject({ bounds: ['-0.9345', '-0.0234'], approximate: false })
  })

  it('marks unavailable derived metric-range chips while preserving removal', () => {
    const filters: FilterAST = {
      and: [{ metricRange: { key: '@derived/rubric_1', min: 0, max: 1 } }],
    }
    const actions = createActions()

    const chips = buildFilterChips(filters, actions, {
      unavailableMetricKeys: ['@derived/rubric_1'],
      metricDisplayNames: { '@derived/rubric_1': 'Rubric score' },
    })

    expect(chips.map((chip) => ({ id: chip.id, label: chip.label }))).toEqual([
      { id: 'metric:@derived/rubric_1', label: 'Rubric score 0–1 (unavailable)' },
    ])
    chips[0].onRemove()
    expect(actions.clearMetricRange).toHaveBeenCalledWith('@derived/rubric_1')
  })
})
