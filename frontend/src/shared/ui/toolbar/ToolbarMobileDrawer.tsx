import React from 'react'
import SortControls, { type SortControlsProps } from './SortControls'
import type { ViewMode } from '../../../lib/types'
import ThemeSettingsMenu, { type GallerySettings } from '../ThemeSettingsMenu'
import ToolbarFilterMenu from './ToolbarFilterMenu'

export interface ToolbarMobileDrawerProps {
  open: boolean
  viewMode?: ViewMode
  sizeControl?: React.ReactNode
  drawerSort?: boolean
  sortControls: SortControlsProps
  settings: GallerySettings
  filtersOpen: boolean
  filtersRef: React.RefObject<HTMLDivElement>
  totalFilterCount: number
  starsInFilterList: number[]
  starCounts?: { [k: string]: number }
  refreshBusy: boolean
  onViewMode?: (value: ViewMode) => void
  onToggleFilters: () => void
  onOpenFilters?: () => void
  onToggleStarsIn?: (value: number) => void
  onClearFilters?: () => void
  onClearSearch?: () => void
  onRefreshRoot?: () => void
}

export default function ToolbarMobileDrawer({
  open,
  viewMode,
  sizeControl,
  drawerSort = true,
  sortControls,
  settings,
  filtersOpen,
  filtersRef,
  totalFilterCount,
  starsInFilterList,
  starCounts,
  refreshBusy,
  onViewMode,
  onToggleFilters,
  onOpenFilters,
  onToggleStarsIn,
  onClearFilters,
  onClearSearch,
  onRefreshRoot,
}: ToolbarMobileDrawerProps): JSX.Element {
  return (
    <div id="mobile-toolbar-controls" className="mobile-drawer" hidden={!open}>
      <div className="mobile-drawer-row" data-inline-sort={!drawerSort || undefined}>
        <button
          data-toolbar-control="drawer-layout-grid"
          className={`mobile-pill ${viewMode === 'grid' ? 'is-active' : ''}`}
          onClick={() => onViewMode?.('grid')}
          aria-pressed={viewMode === 'grid'}
        >
          Grid
        </button>
        <button
          data-toolbar-control="drawer-layout-adaptive"
          className={`mobile-pill ${viewMode === 'adaptive' ? 'is-active' : ''}`}
          onClick={() => onViewMode?.('adaptive')}
          aria-pressed={viewMode === 'adaptive'}
        >
          Justified rows
        </button>
        <div className="mobile-drawer-theme" data-toolbar-control="drawer-theme">
          <ThemeSettingsMenu {...settings} placement="mobile" />
        </div>
        {drawerSort && (
          <>
            <SortControls {...sortControls} drawer />
            <ToolbarFilterMenu
              variant="drawer"
              dataToolbarControl="drawer-filters"
              viewerActive={false}
              filtersOpen={filtersOpen}
              filtersRef={filtersRef}
              totalFilterCount={totalFilterCount}
              starsInFilterList={starsInFilterList}
              starCounts={starCounts}
              onToggleFilters={onToggleFilters}
              onOpenFilters={onOpenFilters}
              onToggleStarsIn={onToggleStarsIn}
              onClearFilters={onClearFilters}
              onClearSearch={onClearSearch}
            />
          </>
        )}
        {sizeControl && (
          <div className="drawer-size">
            <span aria-hidden>Size</span>
            {sizeControl}
          </div>
        )}
        {onRefreshRoot && (
          <button
            data-toolbar-control="drawer-refresh"
            className="mobile-pill"
            onClick={onRefreshRoot}
            aria-label="Refresh root folder"
            aria-busy={refreshBusy || undefined}
            disabled={refreshBusy}
          >
            {refreshBusy ? 'Refreshing…' : 'Refresh'}
          </button>
        )}
      </div>
    </div>
  )
}
