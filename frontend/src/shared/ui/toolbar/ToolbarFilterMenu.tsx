import { ChartColumn, Check, Star } from 'lucide-react'
import React, { useId } from 'react'
import { useToolbarPanel } from './useToolbarPanel'

export interface ToolbarFilterMenuProps {
  viewerActive: boolean
  suppressed?: boolean
  variant?: 'toolbar' | 'drawer'
  dataToolbarControl?: string
  filtersOpen: boolean
  filtersRef: React.RefObject<HTMLDivElement>
  totalFilterCount: number
  starsInFilterList: number[]
  starCounts?: { [k: string]: number }
  onToggleFilters: () => void
  onOpenFilters?: () => void
  onToggleStarsIn?: (value: number) => void
  onClearFilters?: () => void
  onClearSearch?: () => void
}

export default function ToolbarFilterMenu({
  viewerActive,
  suppressed = false,
  variant = 'toolbar',
  dataToolbarControl,
  filtersOpen,
  filtersRef,
  totalFilterCount,
  starsInFilterList,
  starCounts,
  onToggleFilters,
  onOpenFilters,
  onToggleStarsIn,
  onClearFilters,
  onClearSearch,
}: ToolbarFilterMenuProps): JSX.Element {
  const controlsVisible = !suppressed
  const buttonDisabled = viewerActive || suppressed
  const hasActiveFilters = totalFilterCount > 0
  const clear = hasActiveFilters ? onClearFilters : onClearSearch
  const isDrawer = variant === 'drawer'
  const panelId = useId()
  const open = filtersOpen && !buttonDisabled
  const { triggerRef, panelProps } = useToolbarPanel({
    open,
    onClose: onToggleFilters,
    width: 240,
    gap: isDrawer ? 8 : 6,
    focus: 'first-button',
  })
  const buttonClassName = isDrawer
    ? `mobile-pill mobile-pill-filter ${hasActiveFilters ? 'is-active' : ''}`
    : `btn ${hasActiveFilters ? 'btn-active' : 'btn-ghost'}`

  return (
    <div
      ref={filtersRef}
      className={`toolbar-filter ${isDrawer ? 'toolbar-filter-drawer' : ''} relative ${controlsVisible ? '' : 'toolbar-control-hidden'} ${viewerActive ? 'opacity-40 pointer-events-none' : ''}`}
      aria-hidden={!controlsVisible}
    >
      <button
        ref={triggerRef}
        data-toolbar-control={dataToolbarControl}
        className={buttonClassName}
        onClick={() => {
          if (buttonDisabled) return
          onToggleFilters()
        }}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={hasActiveFilters ? `Filters ${totalFilterCount} active` : 'Filters'}
        title="Filters"
        aria-disabled={buttonDisabled}
        aria-hidden={!controlsVisible}
        disabled={buttonDisabled}
        tabIndex={controlsVisible ? 0 : -1}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" />
        </svg>
        <span className="toolbar-filters-label">Filters</span>{' '}
        <span
          className={`toolbar-filters-count ${hasActiveFilters ? '' : 'toolbar-filters-count-hidden'}`}
          aria-hidden={!hasActiveFilters}
        >
          {hasActiveFilters ? totalFilterCount : '0'}
        </span>
      </button>

      {open && (
        <div
          {...panelProps}
          id={panelId}
          role="dialog"
          aria-label="Filters"
          className="dropdown-panel scrollbar-thin"
        >
          <div className="dropdown-label">Rating</div>
          <div>
            {[5, 4, 3, 2, 1, 0].map((value) => {
              const active = starsInFilterList.includes(value)
              const count = starCounts?.[String(value)]
              const amount = count?.toLocaleString()
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={active}
                  aria-label={[
                    value ? `${value} ${value === 1 ? 'star' : 'stars'}` : 'Unrated',
                    count == null ? '' : `${amount} ${count === 1 ? 'image' : 'images'}`,
                  ].filter(Boolean).join(', ')}
                  onClick={() => onToggleStarsIn?.(value)}
                  className="dropdown-item toolbar-rating"
                >
                  <span className={active && value ? 'text-star-active' : undefined}>
                    {value ? [1, 2, 3, 4, 5].map(star => (
                      <Star key={star} size={14} fill={star <= value ? 'currentColor' : 'none'} aria-hidden />
                    )) : 'Unrated'}
                  </span>{' '}
                  <span className="ml-auto text-xs tabular-nums text-muted">{amount}</span>
                  <Check size={14} strokeWidth={2.5} aria-hidden />
                </button>
              )
            })}
          </div>

          <div className="dropdown-divider" />

          <div className="toolbar-filter-actions">
            <button
              type="button"
              className="dropdown-item"
              aria-label="Open metrics panel"
              onClick={() => {
                triggerRef.current?.focus({ preventScroll: true })
                onToggleFilters()
                onOpenFilters?.()
              }}
            >
              <ChartColumn size={15} aria-hidden />
              Metrics
            </button>
            <button
              type="button"
              className="dropdown-item"
              onClick={clear}
              aria-disabled={!clear}
              tabIndex={clear ? undefined : -1}
            >
              {!hasActiveFilters && onClearSearch ? 'Clear search' : 'Clear all filters'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
