import { MediaNavigation, MediaZoom } from './MediaControls'
import FitImageButton from './FitImageButton'
import type { ViewerZoom } from '../../lib/imageTransform'
import { usePopoverDismiss } from '../hooks/usePopoverDismiss'
import React, { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import { Calculator, ChartColumn, Check, Ellipsis, FolderTree, LayoutGrid, ListChecks, Menu, PanelLeft, PanelRight, RefreshCw, Search, SearchCheck, X } from 'lucide-react'
import GalleryScope, { type GalleryNavigation } from './toolbar/GalleryScope'
import SearchField, { useSearchFocus } from './toolbar/SearchField'
import SyncIndicator, { type SyncIndicatorData } from './SyncIndicator'
import type { ContextMenuAnchor, SortTerm, ViewerPosition, ViewMode } from '../../lib/types'
import { LAYOUT_MEDIA_QUERIES } from '../../lib/breakpoints'
import { useMediaQuery } from '../hooks/useMediaQuery'
import SortControls, { type SortControlsProps } from './toolbar/SortControls'
import ToolbarFilterMenu from './toolbar/ToolbarFilterMenu'
import ToolbarMobileDrawer from './toolbar/ToolbarMobileDrawer'
import { useToolbarFocus } from './toolbar/useToolbarFocus'
import type { GallerySettings } from './ThemeSettingsMenu'
import ThumbnailSize from './toolbar/ThumbnailSize'

const panels = {
  folders: { name: 'folders', icon: FolderTree },
  metrics: { name: 'Metrics and Filters', icon: ChartColumn },
  derived: { name: 'Derived Score', icon: Calculator },
  inspector: { name: 'inspector', icon: PanelRight },
}

function PanelButton({ tool, open = false, onToggle, compact = false }: {
  tool: keyof typeof panels
  open?: boolean
  onToggle?: () => void
  compact?: boolean
}) {
  const left = tool !== 'inspector'
  const label = `${open ? 'Hide' : 'Open'} ${panels[tool].name}`
  const Icon = left && !compact ? PanelLeft : panels[tool].icon
  return (
    <button
      type="button"
      className={left && compact ? 'btn btn-icon toolbar-folders' : 'btn btn-icon'}
      data-toolbar-control={left ? 'folders' : 'inspector'}
      aria-controls={left ? 'sidebar-left' : 'sidebar-right'}
      aria-expanded={open}
      aria-label={label}
      title={compact ? label : `${label} (${left ? 'Ctrl+B' : 'Ctrl+Alt+B'})`}
      onClick={onToggle}
    >
      <Icon size={18} aria-hidden>
        {open && !compact && (
          <rect x={left ? 3 : 15} y="3" width="6" height="18" rx="2" fill="currentColor" stroke="none" />
        )}
      </Icon>
    </button>
  )
}

export interface ToolbarProps extends Omit<SortControlsProps, 'disabled' | 'drawer' | 'draft'> {
  rootRef?: React.RefObject<HTMLDivElement>
  viewerNameRef?: React.Ref<HTMLDivElement>
  onViewerActions?: (anchor: ContextMenuAnchor) => void
  viewerMenuOpen?: boolean
  focusSearchRef?: React.Ref<() => void>
  onSearch: (q: string) => void
  onSubmitSearch: (input: HTMLInputElement) => void
  viewerActive?: boolean
  viewerPreview?: boolean
  viewerPosition?: ViewerPosition
  backLabel?: string
  onBack?: () => void
  zoom?: ViewerZoom | null
  onZoomPercentChange?: (p: number | 'fit') => void
  query?: string
  itemCount?: number
  totalCount?: number
  similarityPending?: boolean
  filterCount?: number
  onOpenFilters?: () => void
  starsInFilter?: number[] | null
  onToggleStarsIn?: (v: number) => void
  onClearFilters?: () => void
  filtersOpen: boolean
  setFiltersOpen: (open: boolean) => void
  starCounts?: { [k: string]: number }
  viewMode?: ViewMode
  onViewMode?: (v: ViewMode) => void
  gridItemSize?: number
  onGridItemSize?: (s: number) => void
  leftTool?: Exclude<keyof typeof panels, 'inspector'>
  leftOpen?: boolean
  rightOpen?: boolean
  onToggleLeft?: () => void
  onToggleRight?: () => void
  onRefreshRoot?: () => void
  refreshBusy?: boolean
  onPrevImage?: () => void
  onNextImage?: () => void
  canPrevImage?: boolean
  canNextImage?: boolean
  mobileSearchOpen?: boolean
  onMobileSearchOpenChange?: (open: boolean) => void
  mobileDrawerOpen?: boolean
  onMobileDrawerOpenChange?: (open: boolean) => void
  navigation?: GalleryNavigation
  settings: GallerySettings
  multiSelectMode?: boolean
  selectedCount?: number
  onToggleMultiSelectMode?: () => void
  syncIndicator?: SyncIndicatorData
}

export default function Toolbar({
  rootRef,
  viewerNameRef,
  onViewerActions,
  viewerMenuOpen,
  focusSearchRef,
  onSearch,
  onSubmitSearch,
  viewerActive,
  viewerPreview,
  viewerPosition,
  backLabel = 'Back to grid',
  onBack,
  zoom,
  onZoomPercentChange,
  query = '',
  itemCount,
  totalCount,
  sortSpec,
  pendingSort,
  tableOrder,
  metricKeys,
  metricDisplayNames,
  onSortChange,
  similarityActive = false,
  similarityPending = false,
  filterCount,
  onOpenFilters,
  starsInFilter,
  onToggleStarsIn,
  onClearFilters,
  filtersOpen,
  setFiltersOpen,
  starCounts,
  viewMode,
  onViewMode,
  gridItemSize,
  onGridItemSize,
  leftTool = 'folders',
  leftOpen,
  rightOpen,
  onToggleLeft,
  onToggleRight,
  onRefreshRoot,
  refreshBusy = false,
  onPrevImage,
  onNextImage,
  canPrevImage,
  canNextImage,
  mobileSearchOpen = false,
  onMobileSearchOpenChange,
  mobileDrawerOpen = false,
  onMobileDrawerOpenChange,
  navigation,
  settings,
  multiSelectMode = false,
  selectedCount = 0,
  onToggleMultiSelectMode,
  syncIndicator,
}: ToolbarProps): JSX.Element {
  const filtersRef = useRef<HTMLDivElement>(null)
  const drawerToggle = useRef<HTMLButtonElement>(null)
  const viewerBack = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (viewerActive) viewerBack.current?.focus({ preventScroll: true })
  }, [viewerActive])
  const isNarrow = useMediaQuery(LAYOUT_MEDIA_QUERIES.narrow)
  const collapseSort = useMediaQuery(LAYOUT_MEDIA_QUERIES.compactSort)
  const collapseSize = useMediaQuery(LAYOUT_MEDIA_QUERIES.compactSize)
  const isPhone = useMediaQuery(LAYOUT_MEDIA_QUERIES.phone)
  const isToolbarCompact = useMediaQuery(LAYOUT_MEDIA_QUERIES.toolbarCompact)
  const toolbarFocus = useToolbarFocus({ isNarrow, collapseSort, collapseSize, isPhone, showSelect: !!onToggleMultiSelectMode })
  const showMobileDrawer = isNarrow && !viewerActive
  const selectionAction = multiSelectMode ? 'Done' : 'Select'
  const SelectionIcon = multiSelectMode ? Check : ListChecks
  // A similarity result has a fixed order and no text search. Keep Filters
  // on the toolbar so a narrowed result is still apparent in a small window.
  const drawerSort = showMobileDrawer && collapseSort && !similarityActive
  const isCompactViewer = Boolean(viewerActive) && isToolbarCompact
  const sortSlotsVisible = !isCompactViewer
  const topToolbarActionsVisible = !showMobileDrawer
  const showRefreshButton = Boolean(!viewerActive && onRefreshRoot)
  const showTopRefreshButton = showRefreshButton && topToolbarActionsVisible
  const showDesktopSearch = !viewerActive && !isPhone && (!isNarrow || !similarityActive)
  const showNarrowSearchToggle = !viewerActive && isPhone && !similarityActive
  const searchValue = similarityActive ? '' : query
  const searchDisabled = similarityActive || similarityPending
  const searchActive = Boolean(searchValue.trim())
  const clearSearch = searchActive && !searchDisabled ? () => onSearch('') : undefined
  const mobileSearchInteractive = showNarrowSearchToggle && mobileSearchOpen
  const { inputRef, focusSearch } = useSearchFocus({
    mobile: showNarrowSearchToggle,
    open: mobileSearchOpen,
    disabled: searchDisabled || !!viewerActive,
    setOpen: onMobileSearchOpenChange,
  })
  useImperativeHandle(focusSearchRef, () => focusSearch, [focusSearch])
  const searchField = {
    inputRef, focusSearch, value: searchValue, onChange: onSearch, onSubmit: onSubmitSearch,
    disabled: searchDisabled,
  }

  usePopoverDismiss(filtersOpen, filtersRef, () => setFiltersOpen(false))

  useEffect(() => {
    if (!filtersOpen) return
    if (!sortSlotsVisible || viewerActive || (drawerSort && !mobileDrawerOpen)) {
      setFiltersOpen(false)
    }
  }, [filtersOpen, sortSlotsVisible, viewerActive, drawerSort, mobileDrawerOpen, setFiltersOpen])

  const handleZoomPercentInput = (event: React.FormEvent<HTMLInputElement>) => {
    onZoomPercentChange?.(Number(event.currentTarget.value))
  }

  function dismissDrawer(event: React.KeyboardEvent<HTMLDivElement>) {
    if (!showMobileDrawer || !mobileDrawerOpen || event.key !== 'Escape' || event.defaultPrevented) return
    if (!(event.target instanceof HTMLElement)) return
    const drawer = event.target.closest('#mobile-toolbar-controls')
    if (!drawer && event.target !== drawerToggle.current) return
    // Let the innermost settings, sort or filter popup handle Escape first.
    if (drawer?.querySelector('[aria-haspopup][aria-expanded="true"]')) return
    event.preventDefault()
    onMobileDrawerOpenChange?.(false)
    drawerToggle.current?.focus({ preventScroll: true })
  }

  // The same unfinished order can move between the toolbar and drawer.
  const draft = useState<SortTerm[]>()
  const sortControls = {
    sortSpec, pendingSort, tableOrder, metricKeys, metricDisplayNames, onSortChange, similarityActive,
    disabled: similarityPending, draft,
  }
  const starsInFilterList = starsInFilter ?? []
  const totalFilterCount = getTotalFilterCount(filterCount, starsInFilterList.length)
  const sizeControl = onGridItemSize && (
    <ThumbnailSize size={gridItemSize} onChange={onGridItemSize} />
  )

  return (
    <div
      ref={rootRef}
      {...toolbarFocus}
      className={`toolbar-shell ${viewerActive ? 'toolbar-shell-viewer' : ''} ${isPhone ? 'toolbar-shell-phone' : ''} ${isToolbarCompact ? 'toolbar-shell-compact' : ''} ${showMobileDrawer ? 'toolbar-shell-mobile-browse' : ''} ${showMobileDrawer && mobileDrawerOpen ? 'toolbar-shell-mobile-drawer-open' : ''} col-span-full row-start-1 select-none`}
      role="banner"
      aria-busy={similarityPending || undefined}
      onKeyDown={dismissDrawer}
    >
      <div className="toolbar-left">
        {showMobileDrawer && onToggleLeft && (
          <PanelButton tool={leftTool} open={leftOpen} onToggle={onToggleLeft} compact />
        )}
        {!viewerActive && (
          <GalleryScope count={itemCount} total={totalCount} selectedCount={selectedCount} navigation={navigation} />
        )}
        {topToolbarActionsVisible && onRefreshRoot && (
          <div className="toolbar-slot toolbar-slot-refresh" hidden={!showTopRefreshButton} data-toolbar-slot="refresh">
            <button
              data-toolbar-control="refresh"
              className={`btn btn-icon ${showTopRefreshButton ? '' : 'toolbar-control-hidden'} ${refreshBusy ? 'opacity-50 cursor-not-allowed' : ''}`}
              title={refreshBusy ? 'Refreshing root folder…' : 'Refresh root folder'}
              onClick={onRefreshRoot}
              aria-label="Refresh root folder"
              aria-busy={refreshBusy || undefined}
              aria-disabled={!showTopRefreshButton || refreshBusy}
              aria-hidden={!showTopRefreshButton}
              disabled={!showTopRefreshButton || refreshBusy}
              tabIndex={showTopRefreshButton ? 0 : -1}
            >
              <RefreshCw size={16} aria-hidden />
            </button>
          </div>
        )}
        {!drawerSort && (
          <div className="toolbar-sort">
            {!collapseSort && <div
              className={`toolbar-sort-controls ${sortSlotsVisible ? '' : 'toolbar-control-hidden'}`}
              aria-hidden={!sortSlotsVisible}
            >
              <SortControls {...sortControls} disabled={viewerActive || !sortSlotsVisible || similarityPending} />
            </div>}
            <ToolbarFilterMenu
              viewerActive={Boolean(viewerActive)}
              dataToolbarControl="filters"
              suppressed={!sortSlotsVisible}
              filtersOpen={filtersOpen}
              filtersRef={filtersRef}
              totalFilterCount={totalFilterCount}
              starsInFilterList={starsInFilterList}
              starCounts={starCounts}
              onToggleFilters={() => {
                if (!sortSlotsVisible || viewerActive) return
                setFiltersOpen(!filtersOpen)
              }}
              onOpenFilters={onOpenFilters}
              onToggleStarsIn={onToggleStarsIn}
              onClearFilters={onClearFilters}
              onClearSearch={clearSearch}
            />
          </div>
        )}
        {viewerActive && (
          <MediaNavigation
            backRef={viewerBack}
            backLabel={backLabel}
            onBack={onBack}
            step="image"
            previous={canPrevImage ? onPrevImage : undefined}
            next={canNextImage ? onNextImage : undefined}
          />
        )}
        {viewerActive && (
          <div className="viewer-caption">
            {viewerPosition === 'outside' ? (
              <span className="viewer-progress"><span>Outside results</span></span>
            ) : viewerPosition && (
              <button type="button" className="viewer-progress" data-image-navigation
                data-total={viewerPosition.total.toLocaleString()}
                aria-label={navigation?.onGoToPosition
                  ? `Go to position${viewerPosition.previousOrder ? ' in previous order' : ''}, image ${viewerPosition.current.toLocaleString()} of ${viewerPosition.total.toLocaleString()}`
                  : undefined}
                aria-haspopup="dialog" aria-keyshortcuts="G"
                aria-disabled={!navigation?.onGoToPosition || undefined}
                tabIndex={navigation?.onGoToPosition ? undefined : -1}
                title={viewerPosition.previousOrder
                  ? 'These positions follow the previous order. Return to the grid for the new order.'
                  : navigation?.onGoToPosition ? 'Go to position (G)' : undefined}
                onClick={navigation?.onGoToPosition}>
                <span>{viewerPosition.previousOrder && <small>Previous order</small>}
                  <span className="sr-only">Image </span><b>{viewerPosition.current.toLocaleString()}</b>
                  {' of '}{viewerPosition.total.toLocaleString()}</span>
              </button>
            )}
            <div ref={viewerNameRef} className="media-name-slot" />
          </div>
        )}
      </div>

      <div className="toolbar-center">
        {viewerActive ? (
          <>
            <input
              type="range"
              data-image-slider
              min={zoom?.min ?? 5}
              max={zoom?.max ?? 800}
              step={1}
              value={zoom?.percent ?? 100}
              aria-valuetext={zoom ? `${zoom.percent}%` : 'Fit image to window'}
              onChange={handleZoomPercentInput}
              className="zoom-slider"
              aria-label="Zoom level"
            />
            <MediaZoom
              actual={zoom?.actual}
              preview={viewerPreview}
              toggleActualSize={zoom && onZoomPercentChange ? () => onZoomPercentChange(zoom.actual ? 'fit' : 100) : undefined}
            >
              <FitImageButton
                percent={zoom?.percent ?? null}
                preview={viewerPreview}
                onFit={() => onZoomPercentChange?.('fit')}
              />
            </MediaZoom>
          </>
        ) : (
          !collapseSize && sizeControl && (
            <div className="toolbar-size">
              {!isNarrow && <div className="gallery-layout" role="group" aria-label="Gallery layout">
                <button type="button" className="btn btn-icon" data-toolbar-control="layout-grid" aria-pressed={viewMode === 'grid'} aria-label="Grid"
                  title="Grid" onClick={() => onViewMode?.('grid')}>
                  <LayoutGrid size={16} aria-hidden />
                </button>
                <button type="button" className="btn btn-icon" data-toolbar-control="layout-adaptive" aria-pressed={viewMode === 'adaptive'} aria-label="Justified rows"
                  title="Justified rows" onClick={() => onViewMode?.('adaptive')}>
                  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
                    <rect x="2" y="3" width="12" height="7" rx="1.5" />
                    <rect x="18" y="3" width="4" height="7" rx="1.5" />
                    <rect x="2" y="14" width="6" height="7" rx="1.5" />
                    <rect x="12" y="14" width="10" height="7" rx="1.5" />
                  </svg>
                </button>
              </div>}
              {sizeControl}
            </div>
          )
        )}
      </div>

      <div className="toolbar-right">
        {!isPhone ? (
          <div className="toolbar-slot toolbar-slot-search-desktop" hidden={!showDesktopSearch} data-toolbar-slot="search-desktop">
            <SearchField {...searchField} visible={showDesktopSearch} />
          </div>
        ) : null}
        {!viewerActive && (showMobileDrawer || onToggleMultiSelectMode) && (
          <div className="toolbar-quick">
            {onToggleMultiSelectMode && (
              <button type="button" className="gallery-tool toolbar-select" data-toolbar-control="select"
                title={selectionAction} aria-label={selectionAction}
                aria-pressed={multiSelectMode} disabled={navigation?.selectionDisabled} onClick={onToggleMultiSelectMode}>
                <SelectionIcon size={18} aria-hidden />
                <span>{selectionAction}</span>
              </button>
            )}
            {showMobileDrawer && (
              <PanelButton tool="inspector" open={rightOpen} onToggle={onToggleRight} compact />
            )}
          </div>
        )}
        {viewerActive && (
          <button type="button" className="viewer-actions gallery-tool" aria-label="Image actions"
            title="Download original or copy image link" aria-haspopup="menu"
            aria-expanded={!!viewerMenuOpen} disabled={!onViewerActions}
            data-toolbar-control="viewer-actions"
            onClick={event => onViewerActions?.({ trigger: event.currentTarget })}>
            <Ellipsis size={17} aria-hidden />
          </button>
        )}
        {topToolbarActionsVisible && (
          <div className="toolbar-panels" role="group" aria-label="Panels">
            <PanelButton tool={leftTool} open={leftOpen} onToggle={onToggleLeft} />
            <PanelButton tool="inspector" open={rightOpen} onToggle={onToggleRight} />
          </div>
        )}
        {syncIndicator && (
          <SyncIndicator
            {...syncIndicator}
            isNarrow={isNarrow || isToolbarCompact}
          />
        )}
        {isPhone && (
          <div className="toolbar-slot toolbar-slot-search-toggle" hidden={!showNarrowSearchToggle} data-toolbar-slot="search-toggle">
            <button
              data-toolbar-control="search-toggle"
              className={`btn btn-icon ${showNarrowSearchToggle ? '' : 'toolbar-control-hidden'} ${mobileSearchOpen || searchActive ? 'btn-active' : ''}`}
              aria-label={mobileSearchOpen ? 'Close search' : 'Open search'}
              aria-keyshortcuts={showNarrowSearchToggle && !searchDisabled && !mobileSearchOpen ? '/' : undefined}
              aria-controls={showNarrowSearchToggle ? 'mobile-toolbar-search' : undefined}
              aria-description={searchActive ? `Searching for “${query}”` : undefined}
              aria-expanded={mobileSearchOpen}
              title={searchDisabled ? 'Search disabled' : (mobileSearchOpen ? 'Close search' : 'Search')}
              onClick={() => mobileSearchOpen ? onMobileSearchOpenChange?.(false) : focusSearch()}
              disabled={!showNarrowSearchToggle || searchDisabled}
              aria-hidden={!showNarrowSearchToggle}
              tabIndex={showNarrowSearchToggle ? 0 : -1}
            >
              {searchActive ? <SearchCheck size={19} aria-hidden /> : <Search size={19} aria-hidden />}
            </button>
          </div>
        )}
        {showMobileDrawer && (
          <div className="toolbar-slot toolbar-slot-drawer-toggle" data-toolbar-slot="drawer-toggle">
            <button
              ref={drawerToggle}
              data-toolbar-control="drawer-toggle"
              data-dismiss-overlay={mobileDrawerOpen || undefined}
              className={`btn btn-icon ${mobileDrawerOpen ? 'btn-active' : ''}`}
              aria-label={mobileDrawerOpen ? 'Hide mobile toolbar controls' : 'Show mobile toolbar controls'}
              title={mobileDrawerOpen ? 'Hide controls' : 'Show controls'}
              aria-controls="mobile-toolbar-controls"
              aria-expanded={mobileDrawerOpen}
              onClick={() => onMobileDrawerOpenChange?.(!mobileDrawerOpen)}
            >
              {mobileDrawerOpen ? <X size={20} aria-hidden /> : <Menu size={20} aria-hidden />}
            </button>
          </div>
        )}
      </div>
      {showNarrowSearchToggle && (
        <div
          id="mobile-toolbar-search"
          className={`toolbar-search-row ${mobileSearchInteractive ? 'toolbar-search-row-active' : 'toolbar-search-row-hidden'}`}
          data-toolbar-slot="search-row"
          aria-hidden={!mobileSearchInteractive}
        >
          <SearchField
            {...searchField}
            visible={mobileSearchInteractive}
            mobile
            onClose={() => {
              onMobileSearchOpenChange?.(false)
              rootRef?.current?.querySelector<HTMLButtonElement>('[data-toolbar-control="search-toggle"]')?.focus()
            }}
          />
        </div>
      )}
      {showMobileDrawer && (
        <ToolbarMobileDrawer
          open={mobileDrawerOpen}
          viewMode={viewMode}
          sizeControl={collapseSize ? sizeControl : undefined}
          drawerSort={drawerSort}
          sortControls={sortControls}
          settings={settings}
          filtersOpen={filtersOpen}
          filtersRef={filtersRef}
          totalFilterCount={totalFilterCount}
          starsInFilterList={starsInFilterList}
          starCounts={starCounts}
          refreshBusy={refreshBusy}
          onViewMode={onViewMode}
          onToggleFilters={() => {
            if (viewerActive) return
            setFiltersOpen(!filtersOpen)
          }}
          onOpenFilters={onOpenFilters}
          onToggleStarsIn={onToggleStarsIn}
          onClearFilters={onClearFilters}
          onClearSearch={clearSearch}
          onRefreshRoot={onRefreshRoot}
        />
      )}
    </div>
  )
}

function getTotalFilterCount(filterCount: number | undefined, activeStarsInCount: number): number {
  if (typeof filterCount === 'number') return filterCount
  if (activeStarsInCount > 0) return 1
  return 0
}
