import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import Toolbar from '../../Toolbar'
import GalleryScope from '../GalleryScope'

const mediaQueryMock = vi.fn<(query: string) => boolean>(() => false)

vi.mock('../../Dropdown', () => ({
  default: ({
    options,
  }: {
    options?: Array<{ label?: string; options?: Array<{ value: string; label: string }> }>
  }) => (
    <div data-dropdown-mock="1">
      {options?.flatMap((group) => (
        group.options?.map((option) => (
          <span key={option.value} data-dropdown-option={option.value}>
            {option.label}
          </span>
        )) ?? []
      ))}
    </div>
  ),
}))

vi.mock('../../SyncIndicator', () => ({
  default: () => <div data-sync-indicator-mock="1" />,
}))

vi.mock('../ToolbarFilterMenu', () => ({
  default: () => <div data-filter-menu-mock="1" />,
}))

vi.mock('../ToolbarMobileDrawer', () => ({
  default: () => <div data-mobile-drawer-mock="1" />,
}))

vi.mock('../../../hooks/useMediaQuery', () => ({
  useMediaQuery: (query: string) => mediaQueryMock(query),
}))

describe('Toolbar refresh trigger', () => {
  beforeEach(() => {
    mediaQueryMock.mockReset()
    mediaQueryMock.mockImplementation(() => false)
  })

  it('renders the root refresh icon button when refresh action is provided', () => {
    const html = renderToStaticMarkup(
      <Toolbar
        filtersOpen={false}
        setFiltersOpen={() => {}}
        onSearch={() => {}}
        onSubmitSearch={() => {}}
        onRefreshRoot={() => {}}
        settings={{ value: 'teal', onChange: () => {} }}
      />,
    )

    expect(html).toContain('aria-label="Refresh root folder"')
    expect(html).toContain('title="Refresh root folder"')
  })

  it.each([false, true])('omits Refresh for static datasets on phone=%s', (phone) => {
    mediaQueryMock.mockImplementation(() => phone)
    const html = renderToStaticMarkup(
      <Toolbar
        filtersOpen={false}
        setFiltersOpen={() => {}}
        onSearch={() => {}}
        onSubmitSearch={() => {}}
        settings={{ value: 'teal', onChange: () => {} }}
      />,
    )
    expect(html).not.toContain('aria-label="Refresh root folder"')
  })

  it.each([
    { phone: false, viewer: false, tool: 'folders', label: 'folders' },
    { phone: true, viewer: false, tool: 'metrics', label: 'Metrics and Filters' },
    { phone: true, viewer: true, tool: 'derived', label: 'Derived Score' },
  ] as const)('names both panel actions with $tool selected', ({ phone, viewer, tool, label }) => {
    mediaQueryMock.mockImplementation(() => phone)
    const html = renderToStaticMarkup(
      <Toolbar
        viewerActive={viewer}
        leftTool={tool}
        onToggleLeft={() => {}}
        rightOpen
        filtersOpen={false}
        setFiltersOpen={() => {}}
        onSearch={() => {}}
        onSubmitSearch={() => {}}
        settings={{ value: 'teal', onChange: () => {} }}
      />,
    )
    expect(html).toContain(`aria-controls="sidebar-left" aria-expanded="false" aria-label="Open ${label}"`)
    expect(html).toContain('aria-controls="sidebar-right" aria-expanded="true" aria-label="Hide inspector"')
  })

  it.each([false, true])('shows one viewer position and keeps only visible controls in the tab order on phone=%s', (phone) => {
    mediaQueryMock.mockImplementation(() => phone)
    const html = renderToStaticMarkup(
      <Toolbar
        filtersOpen={false}
        setFiltersOpen={() => {}}
        onSearch={() => {}}
        onSubmitSearch={() => {}}
        viewerActive
        viewerPosition={{ current: 12, total: 250000 }}
        onBack={() => {}}
        canNextImage
        onNextImage={() => {}}
        onRefreshRoot={() => {}}
        settings={{ value: 'teal', onChange: () => {} }}
      />,
    )

    expect(html).toContain('data-toolbar-slot="back"')
    expect(html.match(/class="viewer-progress"/g)).toHaveLength(1)
    expect(html.replace(/<[^>]+>/g, '')).toContain(`Image 12 of ${(250000).toLocaleString()}`)
    expect(html).toMatch(/<div[^>]*data-toolbar-slot="nav"[^>]*data-image-navigation/)
    expect(html).toMatch(/aria-label="Next image"[^>]*aria-disabled="false"/)
    expect(html).toMatch(/aria-label="Previous image"[^>]*aria-disabled="true"/)
    expect(html).toMatch(/<button(?=[^>]*aria-label="Fit image to window")[^>]*aria-disabled="true"/)
    expect(html).not.toMatch(/<button(?=[^>]*aria-label="(?:(?:Previous|Next) image|Fit image to window)")[^>]*\sdisabled=/)
    expect(html).toContain('data-toolbar-control="back"')
    expect(html).not.toMatch(/data-toolbar-control="(?:back|previous-image|next-image)"[^>]*(?:aria-hidden="true"|tabindex="-1")/)
    expect(html).toMatch(/data-toolbar-control="refresh"(?=[^>]*aria-hidden="true")(?=[^>]*disabled="")(?=[^>]*tabindex="-1")/)
    const searchControl = phone ? 'search-toggle' : 'search-desktop'
    expect(html).toMatch(new RegExp(`data-toolbar-control="${searchControl}"(?=[^>]*aria-hidden="true")(?=[^>]*disabled="")(?=[^>]*tabindex="-1")`))
    expect(html).not.toContain('aria-keyshortcuts="/"')
  })

  it.each([false, true])('keeps only one search field with phone=%s', (phone) => {
    mediaQueryMock.mockImplementation((query: string) => phone || query.includes('900px'))

    const html = renderToStaticMarkup(
      <Toolbar
        filtersOpen={false}
        setFiltersOpen={() => {}}
        onSearch={() => {}}
        onSubmitSearch={() => {}}
        onRefreshRoot={() => {}}
        settings={{ value: 'teal', onChange: () => {} }}
      />,
    )

    expect(html.match(/aria-label="Search filename, tags, notes"/g)).toHaveLength(1)
    if (!phone) {
      expect(html).not.toContain('data-toolbar-slot="search-row"')
      expect(html).not.toContain('data-toolbar-control="search-toggle"')
      expect(html).toMatch(/data-toolbar-control="search-desktop"[^>]*aria-keyshortcuts="\/"/)
      return
    }
    expect(html).toContain('data-toolbar-slot="search-row"')
    expect(html).toMatch(/data-toolbar-control="search-toggle"[^>]*aria-keyshortcuts="\/"/)
    expect(html).toMatch(/data-toolbar-control="search-mobile"[^>]*disabled=""[^>]*tabindex="-1"/)
  })

  it('renders metric sort options from folder payload metric keys', () => {
    const html = renderToStaticMarkup(
      <Toolbar
        filtersOpen={false}
        setFiltersOpen={() => {}}
        onSearch={() => {}}
        onSubmitSearch={() => {}}
        metricKeys={['quality_score']}
        settings={{ value: 'teal', onChange: () => {} }}
      />,
    )

    expect(html).toContain('quality_score')
    expect(html).not.toContain('__index_level_0__')
  })

  it('keeps the item-count slot mounted while totals are pending', () => {
    const html = renderToStaticMarkup(
      <Toolbar
        filtersOpen={false}
        setFiltersOpen={() => {}}
        onSearch={() => {}}
        onSubmitSearch={() => {}}
        settings={{ value: 'teal', onChange: () => {} }}
      />,
    )

    expect(html).toContain('class="toolbar-count')
    expect(html).toContain('aria-hidden="true"')
  })

  it('uses metric display names for derived sort options', () => {
    const html = renderToStaticMarkup(
      <Toolbar
        filtersOpen={false}
        setFiltersOpen={() => {}}
        onSearch={() => {}}
        onSubmitSearch={() => {}}
        metricKeys={['@derived/rubric_1']}
        metricDisplayNames={{ '@derived/rubric_1': 'Rubric score' }}
        settings={{ value: 'teal', onChange: () => {} }}
      />,
    )

    expect(html).toContain('>Rubric score</span>')
    expect(html).not.toContain('>@derived/rubric_1</span>')
  })

  it('keeps layout controls separate from the sort menu', () => {
    const html = renderToStaticMarkup(
      <Toolbar
        filtersOpen={false}
        setFiltersOpen={() => {}}
        onSearch={() => {}}
        onSubmitSearch={() => {}}
        viewMode="adaptive"
        onGridItemSize={() => {}}
        settings={{ value: 'teal', onChange: () => {} }}
      />,
    )

    expect(html).not.toContain('data-dropdown-option="layout:')
    expect(html).toContain('aria-pressed="true" aria-label="Justified rows"')
    expect(html).toContain('Justified rows')
    expect(html).not.toContain('Masonry')
  })
})

describe('Gallery scope', () => {
  const navigation = { onClearSelection: vi.fn(), onCompare: vi.fn(), onGoToPosition: vi.fn(), selectionDisabled: false }

  it('keeps the full count and describes a partial selection against the matching items', () => {
    const html = renderToStaticMarkup(
      <GalleryScope navigation={navigation} count={12} total={80} selectedCount={10} />,
    )
    expect(html).toContain('title="12 / 80 items\nGo to position (G)"')
    expect(html).toContain('aria-label="12 / 80 items, Go to position"')
    expect(html).toContain('aria-keyshortcuts="G"')
    expect(html).toContain('aria-label="Clear selection, 10 selected"')
    expect(html).toContain('aria-description="12 matches"')
    expect(html).toContain('10 of 12 matches selected')
  })

  it.each([undefined, 1])('keeps the clear action without suggesting an invalid total of %s', (count) => {
    const html = renderToStaticMarkup(
      <GalleryScope navigation={navigation} count={count} total={count} selectedCount={2} />,
    )
    expect(html).toContain('aria-label="Clear selection, 2 selected"')
    expect(html).not.toContain('2 of')
    expect(html).not.toContain('aria-description=')
  })
})
