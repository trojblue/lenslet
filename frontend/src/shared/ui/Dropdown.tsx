import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { usePopoverDismiss } from '../hooks/usePopoverDismiss'
import {
  MENU_VIEWPORT_MARGIN_PX,
  getDropdownPanelPosition,
  getVisibleViewportBounds,
  subscribeVisibleViewportChanges,
  type MenuSide,
} from '../../lib/menuPosition'
import {
  filterDropdownOptions,
  findEnabledOption,
  findFirstEnabledOption,
  findNextEnabledOption,
  flattenDropdownOptions,
  getDropdownHighlight,
  isDropdownGrouped,
} from './dropdownSearch'

export interface DropdownOption {
  value: string
  label: string
  keywords?: string[]
  icon?: React.ReactNode
  disabled?: boolean
}

export interface DropdownGroup {
  label?: string
  options: DropdownOption[]
}

export interface DropdownProps {
  value: string
  onChange: (value: string) => void
  options: DropdownOption[] | DropdownGroup[]
  placeholder?: string
  compactLabel?: string
  triggerClassName?: string
  panelClassName?: string
  align?: 'left' | 'right'
  width?: number | 'trigger' | 'auto'
  showChevron?: boolean
  title?: string
  disabled?: boolean
  searchable?: boolean | 'auto'
  searchThreshold?: number
  searchPlaceholder?: string
  emptyMessage?: string
  editable?: boolean
  portal?: boolean
  'aria-label'?: string
  'aria-busy'?: React.AriaAttributes['aria-busy']
  'aria-describedby'?: string
  'aria-invalid'?: React.AriaAttributes['aria-invalid']
}

interface FloatingPanelPosition {
  x: number
  y: number
  maxHeight: number
  maxWidth: number
  triggerWidth: number
}

const DEFAULT_SEARCH_THRESHOLD = 12
const DROPDOWN_PANEL_MAX_HEIGHT_PX = 420
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

export function getDropdownPanelClassName(
  panelClassName = '',
  searchable = false,
): string {
  return `dropdown-panel scrollbar-thin ${searchable ? 'dropdown-panel-searchable' : ''} ${panelClassName}`
}

export default function Dropdown({
  value,
  onChange,
  options,
  placeholder = 'Select…',
  compactLabel,
  triggerClassName = '',
  panelClassName = '',
  align = 'left',
  width = 'auto',
  showChevron = true,
  title,
  disabled = false,
  searchable = false,
  searchThreshold = DEFAULT_SEARCH_THRESHOLD,
  searchPlaceholder = 'Search options…',
  emptyMessage = 'No matching options',
  editable = false,
  portal = true,
  'aria-label': ariaLabel,
  'aria-busy': busy,
  'aria-describedby': describedBy,
  'aria-invalid': invalid,
}: DropdownProps) {
  const listboxId = useId()
  const [open, setOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [navigatedValue, setNavigatedValue] = useState<string | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const editableInputRef = useRef<HTMLInputElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const listboxRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const highlightedRef = useRef<HTMLButtonElement>(null)
  const placementRef = useRef<{ side: MenuSide, above: number, below: number } | null>(null)
  const [panelPosition, setPanelPosition] = useState<FloatingPanelPosition | null>(null)

  const flatOptions = useMemo(() => flattenDropdownOptions(options), [options])
  const selectedLabel = flatOptions.find((option) => option.value === value)?.label ?? (value || placeholder)
  const effectiveSearchable = editable || searchable === true || (
    searchable === 'auto' && flatOptions.length >= searchThreshold
  )
  const filteredOptions = useMemo(() => (
    effectiveSearchable
      ? filterDropdownOptions(options, searchQuery)
      : { options, totalCount: flatOptions.length, matchCount: flatOptions.length }
  ), [effectiveSearchable, flatOptions.length, options, searchQuery])
  const visibleFlatOptions = useMemo(
    () => flattenDropdownOptions(filteredOptions.options),
    [filteredOptions.options],
  )
  const highlightedValue = open
    ? getDropdownHighlight(visibleFlatOptions, navigatedValue, searchQuery.trim() ? null : value, editable)
    : null
  const optionIds = useMemo(() => open
    ? new Map(flatOptions.map((option, index) => [option.value, `${listboxId}-option-${index}`]))
    : null, [flatOptions, listboxId, open])
  const activeOptionId = highlightedValue !== null ? optionIds?.get(highlightedValue) : undefined

  const updatePanelPosition = useCallback(() => {
    if (!open) return
    const anchor = containerRef.current
    const panel = panelRef.current
    if (!anchor || !panel) return

    const anchorRect = anchor.getBoundingClientRect()
    const panelRect = panel.getBoundingClientRect()
    const viewport = getVisibleViewportBounds()
    const maxWidth = Math.max(1, viewport.width - MENU_VIEWPORT_MARGIN_PX * 2)
    const panelHeight = Math.min(
      DROPDOWN_PANEL_MAX_HEIGHT_PX,
      Math.max(panel.scrollHeight + panel.offsetHeight - panel.clientHeight, panelRect.height),
    )
    // Filtering can resize the menu. Keep its side until the available space
    // changes, such as when the keyboard appears or the trigger scrolls.
    const above = anchorRect.top - viewport.top
    const below = viewport.bottom - anchorRect.bottom
    const previous = placementRef.current
    const next = getDropdownPanelPosition({
      anchorRect,
      menuSize: { width: panelRect.width, height: panelHeight },
      viewport,
      align,
      preferredSide: previous?.above === above && previous.below === below ? previous.side : undefined,
    })
    placementRef.current = { side: next.side, above, below }

    const maxHeight = Math.min(DROPDOWN_PANEL_MAX_HEIGHT_PX, next.availableHeight)
    const triggerWidth = anchorRect.width
    setPanelPosition((prev) => (
      prev?.x === next.x && prev.y === next.y && prev.maxHeight === maxHeight
        && prev.maxWidth === maxWidth && prev.triggerWidth === triggerWidth
        ? prev : { x: next.x, y: next.y, maxHeight, maxWidth, triggerWidth }
    ))
  }, [align, open])

  const closeDropdown = useCallback((focusTrigger = false) => {
    setOpen(false)
    setSearchQuery('')
    setNavigatedValue(null)
    setPanelPosition(null)
    placementRef.current = null
    if (focusTrigger) {
      const trigger = editableInputRef.current ?? triggerRef.current
      trigger?.focus({ preventScroll: true })
    }
  }, [])

  useIsomorphicLayoutEffect(() => {
    if (!open) return
    if (disabled || containerRef.current?.closest('[hidden], [inert]')) closeDropdown()
  })

  const openDropdown = useCallback((seedQuery?: string) => {
    if (disabled) return
    if (seedQuery !== undefined) setSearchQuery(seedQuery)
    setOpen(true)
  }, [disabled])

  useIsomorphicLayoutEffect(() => {
    updatePanelPosition()
  }, [filteredOptions.options, panelPosition?.maxWidth, panelPosition?.triggerWidth, updatePanelPosition, width])

  usePopoverDismiss(open, containerRef, closeDropdown, panelRef)

  useEffect(() => {
    if (!open) return
    const onViewportChange = () => updatePanelPosition()
    const unsubscribeViewport = subscribeVisibleViewportChanges(onViewportChange)
    const resizeObserver = typeof ResizeObserver === 'undefined'
      ? null
      : new ResizeObserver(updatePanelPosition)
    if (panelRef.current) resizeObserver?.observe(panelRef.current)
    if (containerRef.current) resizeObserver?.observe(containerRef.current)

    return () => {
      unsubscribeViewport()
      resizeObserver?.disconnect()
    }
  }, [open, updatePanelPosition])

  const visible = open && panelPosition !== null
  useIsomorphicLayoutEffect(() => {
    if (!visible || editable) return
    const target = searchInputRef.current ?? listboxRef.current
    target?.focus({ preventScroll: true })
  }, [editable, effectiveSearchable, visible])

  useIsomorphicLayoutEffect(() => {
    if (!visible) return
    highlightedRef.current?.scrollIntoView({ block: 'nearest' })
  }, [highlightedValue, panelPosition?.maxHeight, searchQuery, visible])

  const handleSelect = useCallback((optValue: string) => {
    closeDropdown(!editable)
    onChange(optValue)
  }, [closeDropdown, editable, onChange])

  const moveHighlight = (direction: 1 | -1) => {
    setNavigatedValue(findNextEnabledOption(visibleFlatOptions, highlightedValue, direction)?.value ?? null)
  }

  const selectHighlighted = () => {
    if (highlightedValue !== null) handleSelect(highlightedValue)
  }

  const handlePanelKeyDown = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing) {
      event.stopPropagation()
      return
    }
    const searching = event.target === searchInputRef.current
    if (event.key === 'Tab') {
      // Continue the page's tab order from the trigger, even for a portal.
      closeDropdown(true)
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      moveHighlight(1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      moveHighlight(-1)
    } else if (!searching && event.key === 'Home') {
      event.preventDefault()
      setNavigatedValue(findFirstEnabledOption(visibleFlatOptions)?.value ?? null)
    } else if (!searching && event.key === 'End') {
      event.preventDefault()
      setNavigatedValue(findNextEnabledOption(visibleFlatOptions, null, -1)?.value ?? null)
    } else if (event.key === 'Enter' || (!searching && event.key === ' ')) {
      event.preventDefault()
      selectHighlighted()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      closeDropdown(true)
    }
  }

  const handleTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return
    if (open) return handlePanelKeyDown(event)
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      openDropdown()
      if (event.key === 'ArrowUp' && !findEnabledOption(flatOptions, value)) {
        moveHighlight(-1)
      }
    } else if (effectiveSearchable && isPrintableKey(event) && event.key !== ' ') {
      event.preventDefault()
      openDropdown(event.key)
    }
  }

  const handleEditableKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return
    if (event.nativeEvent.isComposing) {
      event.stopPropagation()
      return
    }
    if (event.key === 'Tab' && open) {
      closeDropdown()
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (!open) openDropdown(searchQuery)
      moveHighlight(1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) openDropdown(searchQuery)
      moveHighlight(-1)
    } else if (event.key === 'Enter' && open) {
      event.preventDefault()
      if (highlightedValue !== null) selectHighlighted()
      else closeDropdown()
    } else if (event.key === 'Escape' && open) {
      event.preventDefault()
      closeDropdown()
    }
  }

  const renderOptions = (opts: DropdownOption[]) => {
    return opts.map((opt) => (
      <button
        key={opt.value}
        type="button"
        tabIndex={-1}
        id={optionIds?.get(opt.value)}
        ref={opt.value === highlightedValue ? highlightedRef : undefined}
        className="dropdown-item"
        data-highlighted={opt.value === highlightedValue}
        disabled={opt.disabled}
        onClick={() => !opt.disabled && handleSelect(opt.value)}
        role="option"
        aria-selected={opt.value === value}
      >
        {opt.icon && <span className="shrink-0">{opt.icon}</span>}
        <span className="dropdown-item-label">{opt.label}</span>
        <span className="dropdown-item-check" aria-hidden="true">
          {opt.value === value && (
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="text-accent">
              <polyline points="20 6 9 17 4 12" />
            </svg>
          )}
        </span>
      </button>
    ))
  }

  const minimumWidth = effectiveSearchable ? 184 : width === 'trigger' ? 96 : 160
  const panelStyle: React.CSSProperties = {
    position: 'fixed',
    left: panelPosition?.x ?? 0,
    top: panelPosition?.y ?? 0,
    visibility: visible ? 'visible' : 'hidden',
    maxHeight: panelPosition?.maxHeight,
    maxWidth: panelPosition?.maxWidth,
    minWidth: Math.min(minimumWidth, panelPosition?.maxWidth ?? minimumWidth),
    width: width === 'trigger' ? panelPosition?.triggerWidth : width === 'auto' ? 'max-content' : width,
  }

  const panelNode = open ? (
    <div
      ref={panelRef}
      className={getDropdownPanelClassName(panelClassName, effectiveSearchable && !editable)}
      style={panelStyle}
      role={portal && ariaLabel ? 'region' : 'group'}
      aria-label={ariaLabel}
      onKeyDown={handlePanelKeyDown}
    >
      {effectiveSearchable && !editable && (
        <div className="dropdown-search-wrap">
          <input
            ref={searchInputRef}
            className="dropdown-search-input"
            size={1}
            value={searchQuery}
            role="searchbox"
            aria-controls={listboxId}
            aria-activedescendant={activeOptionId}
            aria-label={`Search ${ariaLabel ?? 'options'}`}
            placeholder={searchPlaceholder}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              setSearchQuery(event.currentTarget.value)
              setNavigatedValue(null)
            }}
          />
        </div>
      )}
      <div
        id={listboxId}
        ref={listboxRef}
        role="listbox"
        aria-label={ariaLabel}
        tabIndex={effectiveSearchable ? undefined : -1}
        aria-activedescendant={effectiveSearchable ? undefined : activeOptionId}
        onMouseDown={(event) => event.preventDefault()}
      >
        {visibleFlatOptions.length ? (
          isDropdownGrouped(filteredOptions.options) ? (
            filteredOptions.options.map((group, idx) => (
              <div key={group.label || idx} role="group" aria-label={group.label}>
                {group.label && <div className="dropdown-label" aria-hidden>{group.label}</div>}
                {renderOptions(group.options)}
                {idx < filteredOptions.options.length - 1 && <div className="dropdown-divider" aria-hidden />}
              </div>
            ))
          ) : (
            renderOptions(filteredOptions.options)
          )
        ) : (
          <div className="dropdown-empty" role="option" aria-disabled="true">{emptyMessage}</div>
        )}
      </div>
      {effectiveSearchable && (
        <div className="sr-only" role="status">
          {searchQuery.trim() && (filteredOptions.matchCount === 0 ? emptyMessage
            : `${filteredOptions.matchCount} of ${filteredOptions.totalCount} options`)}
        </div>
      )}
    </div>
  ) : null

  return (
    <div ref={containerRef} className="relative">
      {editable ? (
        <input
          ref={editableInputRef}
          type="text"
          className={`dropdown-trigger ${triggerClassName}`}
          value={value}
          placeholder={placeholder}
          disabled={disabled}
          title={title}
          role="combobox"
          aria-label={ariaLabel}
          aria-busy={busy}
          aria-describedby={describedBy}
          aria-invalid={invalid}
          aria-autocomplete="list"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          aria-activedescendant={activeOptionId}
          autoComplete="off"
          spellCheck={false}
          onFocus={() => openDropdown('')}
          onClick={() => {
            if (!open) openDropdown('')
          }}
          onChange={(event) => {
            const nextValue = event.currentTarget.value
            onChange(nextValue)
            setSearchQuery(nextValue)
            setNavigatedValue(null)
            if (!open) openDropdown(nextValue)
          }}
          onKeyDown={handleEditableKeyDown}
        />
      ) : (
        <button
          ref={triggerRef}
          type="button"
          className={`dropdown-trigger ${triggerClassName}`}
          data-compact-label={compactLabel}
          onClick={() => open ? closeDropdown() : openDropdown()}
          onKeyDown={handleTriggerKeyDown}
          disabled={disabled}
          title={title}
          aria-label={ariaLabel && selectedLabel ? `${ariaLabel} ${selectedLabel}` : ariaLabel}
          aria-busy={busy}
          aria-describedby={describedBy}
          aria-invalid={invalid}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
        >
          <span className="truncate">{selectedLabel}</span>
          {showChevron && (
            <svg
              aria-hidden
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className={`shrink-0 opacity-60 transition-transform ${open ? 'rotate-180' : ''}`}
            >
              <polyline points="6 9 12 15 18 9" />
            </svg>
          )}
        </button>
      )}

      {panelNode && typeof document !== 'undefined' && portal
        ? createPortal(panelNode, document.body)
        : panelNode}
    </div>
  )
}

function isPrintableKey(event: React.KeyboardEvent): boolean {
  return event.key.length === 1 && !event.altKey && !event.ctrlKey && !event.metaKey
}
