import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { railWindow } from '../GalleryRail'
import GridTopStack from '../GridTopStack'
import type { StatusBarProps } from '../StatusBar'

describe('gallery rail overflow', () => {
  it('offers each cropped filter in turn without presenting a partial threshold', () => {
    const view = { left: 343, right: 579 }
    const at = (offset: number) => railWindow(view, offset, 122, 24,
      [[343, 425], [429, 487], [491, 565], [569, 701]].map(([left, right]) => ({
        left: left - offset, right: right - offset,
      })))
    expect(at(0)).toEqual({ edges: 'end', sides: [null, null, 'end', 'end'] })
    expect(at(84)).toEqual({ edges: 'both', sides: ['start', 'start', null, 'end'] })
    expect(at(121.75)).toEqual({ edges: 'start', sides: ['start', 'start', null, null] })
  })

  it('keeps the strip populated while swiping between wide controls', () => {
    const view = { left: 0, right: 170 }
    expect(railWindow(view, 40, 120, 28, [{ left: -40, right: 100 }, { left: 104, right: 250 }]))
      .toEqual({ edges: 'both', sides: [null, null] })
    expect(railWindow(view, 0, 0, 28, [view])).toEqual({ edges: null, sides: [null] })
  })
})

function makeStatusBarProps(overrides: Partial<StatusBarProps> = {}): StatusBarProps {
  return {
    indexing: null,
    updateCount: 0,
    onRevealOffView: () => {},
    onClearOffView: () => {},
    browserZoomPercent: null,
    ...overrides,
  }
}

function renderGridTopStack(overrides: Partial<Parameters<typeof GridTopStack>[0]> = {}): string {
  return renderToStaticMarkup(
    <GridTopStack
      statusBarProps={makeStatusBarProps()}
      onReturnToGrid={() => {}}
      actionFeedback={null}
      similarity={null}
      onExitSimilarity={() => {}}
      filterChips={[]}
      onClearFilters={() => {}}
      {...overrides}
    />,
  )
}

describe('GridTopStack rail', () => {
  it('lets a pending search be cancelled without announcing results before their rows are ready', () => {
    const entering = renderGridTopStack({ similarityPending: true })
    expect(entering).toContain('Cancel similarity search')
    expect(entering).not.toContain('Exit similarity')
    const leaving = renderGridTopStack({
      similarityPending: true,
      similarity: { embedding: 'clip', queryPath: '/seed.jpg', minScore: null, topK: 50 },
    })
    expect(leaving).toContain('Similar to seed.jpg')
    expect(leaving).toMatch(/aria-label="Exit similarity"[^>]*disabled/)
  })

  it('identifies cross-folder matches, including the run of a duplicated seed', () => {
    const search = { embedding: 'embedding', queryPath: '/Run 2/match_7.jpg', minScore: 0.500013579, topK: 12 }
    const html = renderGridTopStack({ similarity: search, onAdjustSearch: () => {} })
    expect(html).toContain('All folders')
    expect(html).toContain('Similar to Run 2/match_7.jpg, adjust search')
    expect(html).toContain('Minimum score <span aria-hidden="true">≈0.50001358</span>')
    expect(html).toContain('<span class="sr-only">0.500013579</span>')
    expect(html).toContain('Limit 12')
    const vector = renderGridTopStack({ similarity: { ...search, queryPath: null } })
    expect(vector).toContain('Private vector search')
    expect(vector).not.toContain('adjust search')
  })

  it('uses no space or tab stop without context', () => {
    const html = renderGridTopStack()
    expect(html).toContain('data-filter-count="0"')
    expect(html).toContain('data-grid-top-rail="true"')
    expect(html).toContain('aria-label="Gallery filters and status"')
    expect(html).toContain('tabindex="-1"')
    expect(html).toContain('hidden=""')
  })

  it('shows active filters inside the same rail', () => {
    const html = renderGridTopStack({
      filterChips: [
        {
          id: 'star',
          label: 'Stars: 5',
          onRemove: () => {},
        },
      ],
    })
    expect(html).toContain('data-filter-count="1"')
    expect(html).toContain('tabindex="0"')
    expect(html).not.toMatch(/<div[^>]+hidden[^>]*data-grid-top-stack/)
    expect(html).toContain('Stars: 5')
    expect(html).toContain('Clear filter Stars: 5')
    expect(html).not.toContain('Clear all')
  })

  it('keeps a bulk clear action specific to filters when search is also visible', () => {
    const filterChips = [
      { id: 'width', label: 'Width > 500', onRemove: () => {} },
      { id: 'stars', label: 'Unrated', onRemove: () => {} },
    ]
    expect(renderGridTopStack({ filterChips })).toContain('Clear all')
    const collapsedSearch = { value: 'prediction', onClear: () => {} }
    expect(renderGridTopStack({ filterChips, collapsedSearch })).toContain('Clear filters')
  })

  it('keeps the settled result and scope available during selection without adding a row', () => {
    const scope = { resultCount: 146333, scopeTotal: 240590, onGoToPosition: () => {} }
    expect(renderGridTopStack(scope)).not.toContain('data-gallery-result-count')
    const html = renderGridTopStack({
      ...scope,
      filterChips: [{ id: 'width', label: 'Width > 500', onRemove: () => {} }],
    })
    const label = `${scope.resultCount.toLocaleString()} of ${scope.scopeTotal.toLocaleString()}`
    expect(html).toContain(`aria-label="${label}, Go to position"`)
    expect(html.replace(/<[^>]+>/g, '')).toContain(label)
    expect(html).toContain('aria-keyshortcuts="G"')
  })

  it('names a wrapped text filter with the entire literal criterion', () => {
    const term = 'validation_0324'
    const label = `Filename excludes “${term}”`
    const html = renderGridTopStack({
      filterChips: [{ id: 'name-not-contains', label, summary: { field: 'Filename excludes', term }, onRemove: () => {} }],
    })
    expect(html).toContain(`aria-label="Clear filter ${label}"`)
    expect(html).toContain(`title="Clear filter ${label}"`)
    expect(html.replace(/<[^>]+>/g, '')).toContain(label)
  })

  it('shows compact bounds and file basenames while exposing each exact clear action', () => {
    const range = 'composition 0.16101816972392985–0.6116995217445491'
    const choices = 'alternate is /photos/train/canopy.jpg, /photos/test/campsite.jpg'
    const html = renderGridTopStack({
      filterChips: [
        {
          id: 'metric:composition', label: range, onRemove: () => {},
          summary: { field: 'composition', bounds: ['0.161', '0.612'], approximate: true, unavailable: false },
        },
        {
          id: 'categorical:alternate', label: choices, onRemove: () => {},
          summary: { field: 'alternate', options: ['canopy.jpg', 'campsite.jpg'], more: 0 },
        },
      ],
    })
    expect(html).toContain('aria-label="Clear filter composition 0.161–0.612"')
    for (const label of [range, choices]) {
      expect(html).toContain(`aria-description="${label}"`)
      expect(html).toContain(`title="Clear filter ${label}"`)
    }
    expect(html).toContain('lucide-equal-approximately')
    const visible = html.replace(/<[^>]+>/g, '')
    expect(visible).toContain('0.161–0.612')
    expect(visible).toContain('canopy.jpg')
    expect(visible).toContain('campsite.jpg')
    expect(visible).not.toContain('/photos/')
    expect(visible).not.toContain('0.16101816972392985')
  })

  it('shows action errors inside the same rail', () => {
    const html = renderGridTopStack({
      actionFeedback: { kind: 'error', message: 'Upload failed' },
    })
    expect(html).toContain('Upload failed')
    expect(html).toContain('role="status"')
  })

  it('exposes an earlier page only when the gallery starts after the first image', () => {
    const earlierImages = {
      offset: 10, loaded: 7, pending: false, loadingPrevious: false, failed: false,
      loadPrevious: () => {}, goToStart: () => {},
    }
    const html = renderGridTopStack({ earlierImages })
    expect(html).toContain('11–17')
    expect(html).toContain('Load previous')
    expect(html).toContain('Go to start')
    expect(html).not.toContain('aria-disabled="true"')
    for (const change of [{ offset: 0 }, { loaded: 0 }]) {
      expect(renderGridTopStack({ earlierImages: { ...earlierImages, ...change } })).not.toContain('data-gallery-range')
    }

    const pending = renderGridTopStack({ earlierImages: { ...earlierImages, pending: true, loadingPrevious: true } })
    expect(pending).toContain('11–17')
    expect(pending).toContain('Load previous')
    expect(pending).not.toContain('Loading…')
    expect(pending).toContain('aria-busy="true"')
    expect(pending.match(/aria-disabled="true"/g)).toHaveLength(2)
    const failed = renderGridTopStack({ earlierImages: { ...earlierImages, failed: true } })
    expect(failed).toContain('11–17')
    expect(failed).toContain('Retry loading previous images')
    expect(failed).not.toContain('aria-disabled="true"')
  })
})
