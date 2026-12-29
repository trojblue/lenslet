import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import ToolbarMobileDrawer from '../ToolbarMobileDrawer'

vi.mock('../../Dropdown', () => ({
  default: () => <div data-dropdown-mock="1" />,
}))

const baseProps = {
  open: true,
  viewMode: 'grid' as const,
  sortControls: {},
  settings: { value: 'teal' as const, onChange: () => {} },
  filtersOpen: false,
  filtersRef: { current: null },
  totalFilterCount: 0,
  starsInFilterList: [],
  refreshBusy: false,
  onToggleFilters: () => {},
  onRefreshRoot: () => {},
}

describe('ToolbarMobileDrawer theme mount', () => {
  it('renders shared ThemeSettingsMenu trigger in mobile drawer row', () => {
    const html = renderToStaticMarkup(
      <ToolbarMobileDrawer
        {...baseProps}
      />,
    )

    expect(html).toContain('theme-settings-menu-trigger-mobile')
    expect(html).toContain('aria-label="Settings"')
  })

  it('keeps shared settings reachable when launch session metadata is present', () => {
    const html = renderToStaticMarkup(
      <ToolbarMobileDrawer
        {...baseProps}
        settings={{
          ...baseProps.settings,
          launchSession: {
            kind: 'hf_dataset',
            loaded_from_label: 'Hugging Face dataset',
            target_label: 'owner/repo',
            title_label: 'owner/repo',
            copy_command: 'lenslet owner/repo',
          },
        }}
      />,
    )

    expect(html).toContain('theme-settings-menu-trigger-mobile')
    expect(html).toContain('aria-label="Settings"')
  })

  it('keeps inline actions out of the drawer', () => {
    const html = renderToStaticMarkup(
      <ToolbarMobileDrawer
        {...baseProps}
        drawerSort={false}
      />,
    )

    expect(html).not.toContain('data-toolbar-control="drawer-sort"')
    expect(html).not.toContain('data-toolbar-control="drawer-filters"')
    expect(html).not.toContain('toolbar-control-hidden')
  })

  it('keeps moved command handlers represented in the wrapped drawer', () => {
    const html = renderToStaticMarkup(
      <ToolbarMobileDrawer
        {...baseProps}
        sizeControl={<input type="range" aria-label="Thumbnail size" />}
      />,
    )

    expect(html).toContain('data-toolbar-control="drawer-layout-grid"')
    expect(html).toContain('data-toolbar-control="drawer-layout-adaptive"')
    expect(html).toContain('Justified rows')
    expect(html).not.toContain('Masonry')
    expect(html).toContain('data-toolbar-control="drawer-sort"')
    expect(html).toContain('data-toolbar-control="drawer-filters"')
    expect(html).toContain('data-toolbar-control="drawer-refresh"')
    expect(html).toContain('aria-label="Thumbnail size"')
  })
})
