import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CompactLabel, selectedLabelParts } from './CompactLabel'
import { Check, ChevronDown } from 'lucide-react'
import { usePopoverDismiss } from '../hooks/usePopoverDismiss'
import {
  MENU_VIEWPORT_MARGIN_PX,
  getDropdownPanelPosition,
  getVisibleViewportBounds,
  subscribeVisibleViewportChanges,
  type MenuSide,
  type MenuSize,
} from '../../lib/menuPosition'
import {
  filterDropdownOptions,
  findEnabledOption,
  findFirstEnabledOption,
  findNextEnabledOption,
  findOptionByPrefix,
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
  /** Keep leading choices in view while browsing long lists. */
  pinned?: boolean
}

export interface DropdownProps {
  value: string
  onChange: (value: string) => void
  options: DropdownOption[] | DropdownGroup[]
  placeholder?: string
  compactLabel?: string
  /** Summarize a compound choice without changing its label in the list. */
  selection?: { label: string, suffix: string, description: string }
  /** A list choice can hand the same trigger over to a follow-up dialog. */
  dialog?: { id: string, triggerRef: React.RefObject<HTMLButtonElement>, onClose: () => void }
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
  /** Keyboard selection and Escape always return to the trigger. */
  restoreFocusOnPointerSelect?: boolean
  'aria-label'?: string
  'aria-busy'?: React.AriaAttributes['aria-busy']
  'aria-describedby'?: string
  'aria-invalid'?: React.AriaAttributes['aria-invalid']
}

interface FloatingPanelPosition {
  x: number
  y: number
  minHeight?: number
  minWidth: number
  maxHeight: number
  maxWidth: number
  triggerWidth: number
}

type OpenMode = 'pointer' | 'keyboard'

const DEFAULT_SEARCH_THRESHOLD = 12
const DROPDOWN_PANEL_MAX_HEIGHT_PX = 420
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

type ScrollAnchor = { row: HTMLElement, offset: number }

// A resize can pin or unpin the first group. Keep the reader's row
// relative to the same visible edge used by keyboard scrolling.
function optionInset(active: HTMLElement | null) {
  return active ? parseFloat(getComputedStyle(active).scrollMarginTop) || 0 : 0
}

// A user can scroll away from the active option without changing it.
// Sample one row below sticky controls, independent of list length.
function browseAnchor(panel: HTMLElement, active: HTMLElement | null): ScrollAnchor | null {
  // Home can scroll to a pinned option above the first ordinary row.
  if (!panel.scrollTop && active?.closest('.dropdown-pinned-group')) return null
  const bounds = panel.getBoundingClientRect()
  const top = bounds.top + optionInset(active)
  const current = active?.getBoundingClientRect()
  if (current && current.top >= top - 1 && current.bottom <= bounds.bottom + 1) return null
  const hit = document.elementFromPoint(bounds.left + bounds.width / 2, top + 12)
  const row = hit?.closest<HTMLElement>('[role="option"], .dropdown-label')
  return row && panel.contains(row) ? { row, offset: row.getBoundingClientRect().top - top } : null
}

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
  selection,
  dialog,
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
  restoreFocusOnPointerSelect = true,
  'aria-label': ariaLabel,
  'aria-busy': busy,
  'aria-describedby': describedBy,
  'aria-invalid': invalid,
}: DropdownProps) {
  const listboxId = useId()
  const [openMode, setOpenMode] = useState<OpenMode | null>(null)
  const open = openMode !== null
  const [searchQuery, setSearchQuery] = useState('')
  const [navigatedValue, setNavigatedValue] = useState<string | null>(null)
  const typed = useRef<{ prefix: string; at: number } | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const triggerRef = dialog?.triggerRef ?? buttonRef
  const editableInputRef = useRef<HTMLInputElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const listboxRef = useRef<HTMLDivElement>(null)
  const pinnedRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const highlightedRef = useRef<HTMLButtonElement>(null)
  const scrollAnchor = useRef<ScrollAnchor | null>(null)
  const placementRef = useRef<{ side: MenuSide, above: number, below: number, size: MenuSize } | null>(null)
  const [panelPosition, setPanelPosition] = useState<FloatingPanelPosition | null>(null)

  const flatOptions = useMemo(() => flattenDropdownOptions(options), [options])
  const selectedLabel = selection?.label ?? flatOptions.find((option) => option.value === value)?.label ?? (value || placeholder)
  const labelParts = useMemo(() => selectedLabelParts(selectedLabel, flatOptions), [selectedLabel, flatOptions])
  const effectiveSearchable = editable || searchable === true || (
    searchable === 'auto' && flatOptions.length >= searchThreshold
  )
  const hasSearchField = effectiveSearchable && !editable
  // A compact field can share a row with a weight or an action. Give its
  // choices the same reading width with or without the search field.
  const minimumWidth = effectiveSearchable || width === 'trigger' ? 184 : 160
  // Measure the whole list while hidden, even if a printable key opened it.
  const query = hasSearchField && !panelPosition ? '' : searchQuery
  const filteredOptions = useMemo(() => (
    effectiveSearchable
      ? filterDropdownOptions(options, query)
      : { options, totalCount: flatOptions.length, matchCount: flatOptions.length }
  ), [effectiveSearchable, flatOptions.length, options, query])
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
  // Keep the active descendant and scroll target on pointer open. Draw its
  // ring only for keyboard use, including an arrow after a mouse click.
  const showFocus = openMode === 'keyboard' || navigatedValue !== null || searchQuery !== ''

  const updatePanelPosition = useCallback(() => {
    if (!open) return
    const anchor = containerRef.current
    const panel = panelRef.current
    if (!anchor || !panel) return

    const anchorRect = anchor.getBoundingClientRect()
    const panelRect = panel.getBoundingClientRect()
    const viewport = getVisibleViewportBounds()
    const maxWidth = Math.max(1, viewport.width - MENU_VIEWPORT_MARGIN_PX * 2)
    const previous = placementRef.current
    // Keep the search field in place when matches disappear. Remember the
    // unconstrained list size so the on-screen keyboard can come and go.
    const priorSize = hasSearchField ? previous?.size : undefined
    const autoSearchWidth = hasSearchField && width === 'auto'
    const size = {
      width: Math.max(panelRect.width, autoSearchWidth ? priorSize?.width ?? 0 : 0),
      height: Math.min(DROPDOWN_PANEL_MAX_HEIGHT_PX, Math.max(
        panel.scrollHeight + panel.offsetHeight - panel.clientHeight, panelRect.height, priorSize?.height ?? 0,
      )),
    }
    // Filtering can resize the menu. Keep its side until the available space
    // changes, such as when the keyboard appears or the trigger scrolls.
    const above = anchorRect.top - viewport.top
    const below = viewport.bottom - anchorRect.bottom
    const next = getDropdownPanelPosition({
      anchorRect,
      menuSize: size,
      viewport,
      align,
      preferredSide: previous?.above === above && previous.below === below ? previous.side : undefined,
    })
    placementRef.current = { side: next.side, above, below, size }

    const maxHeight = Math.min(DROPDOWN_PANEL_MAX_HEIGHT_PX, next.availableHeight)
    const minWidth = Math.min(maxWidth, autoSearchWidth ? size.width : minimumWidth)
    const minHeight = hasSearchField && next.side === 'above' ? Math.min(size.height, maxHeight) : undefined
    const triggerWidth = anchorRect.width
    setPanelPosition((prev) => (
      prev?.x === next.x && prev.y === next.y && prev.maxHeight === maxHeight
        && prev.minWidth === minWidth && prev.minHeight === minHeight
        && prev.maxWidth === maxWidth && prev.triggerWidth === triggerWidth
        ? prev : { x: next.x, y: next.y, minHeight, minWidth, maxHeight, maxWidth, triggerWidth }
    ))
  }, [align, hasSearchField, minimumWidth, open, width])

  const closeDropdown = useCallback((focusTrigger = false) => {
    typed.current = null
    setOpenMode(null)
    setSearchQuery('')
    setNavigatedValue(null)
    setPanelPosition(null)
    placementRef.current = null
    if (focusTrigger) {
      const trigger = editableInputRef.current ?? buttonRef.current
      trigger?.focus({ preventScroll: true })
    }
  }, [])

  useIsomorphicLayoutEffect(() => {
    if (!open) return
    if (disabled || containerRef.current?.closest('[hidden], [inert]')) closeDropdown()
  })

  const openDropdown = useCallback((mode: OpenMode, seedQuery = '') => {
    if (disabled) return
    setSearchQuery(seedQuery)
    setOpenMode(mode)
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
    scrollAnchor.current = null
  }, [highlightedValue, searchQuery, visible])

  useIsomorphicLayoutEffect(() => {
    const panel = panelRef.current
    if (!panel || !visible) return
    // Leave at least as much room for browsing as for the pinned group.
    // With a short viewport or on-screen keyboard, scroll each choice
    // independently so even the last one in that group can come into view.
    const pinned = pinnedRef.current
    if (pinned) {
      const height = pinned.offsetHeight
      const space = panel.clientHeight - (searchInputRef.current?.parentElement?.offsetHeight ?? 0)
      const fits = space >= 2 * height
      pinned.style.position = fits ? 'sticky' : ''
      panel.style.setProperty('--dropdown-pinned-height', fits ? `${height}px` : '')
    } else {
      panel.style.removeProperty('--dropdown-pinned-height')
    }
    // A narrower panel can wrap names or switch every option to a larger
    // touch target without changing the available height.
    const anchor = scrollAnchor.current
    if (anchor && panel.contains(anchor.row)) {
      const top = panel.getBoundingClientRect().top + optionInset(highlightedRef.current)
      panel.scrollTop += anchor.row.getBoundingClientRect().top - top - anchor.offset
    } else if (pinned?.style.position === 'sticky' && pinned.contains(highlightedRef.current)) {
      panel.scrollTop = 0
    } else {
      highlightedRef.current?.scrollIntoView({ block: 'nearest' })
    }
  }, [highlightedValue, panelPosition?.maxHeight, panelPosition?.maxWidth, panelPosition?.triggerWidth, searchQuery, visible])

  const handleSelect = useCallback((optValue: string, restoreFocus = true) => {
    closeDropdown(!editable && restoreFocus)
    onChange(optValue)
  }, [closeDropdown, editable, onChange])

  const moveHighlight = (direction: 1 | -1) => {
    setNavigatedValue(findNextEnabledOption(visibleFlatOptions, highlightedValue, direction)?.value ?? null)
  }

  const highlightByKey = (key: string) => {
    const at = performance.now()
    const previous = typed.current
    const letter = key.toLowerCase()
    const prefix = previous && at - previous.at < 700 && previous.prefix !== letter
      ? previous.prefix + letter : letter
    const match = findOptionByPrefix(visibleFlatOptions, navigatedValue ?? value, prefix)
    typed.current = match ? { prefix, at } : null
    if (match) setNavigatedValue(match.value)
    return !!match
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
    if (!effectiveSearchable && isPrintableKey(event) && event.key !== ' ') {
      event.preventDefault()
      highlightByKey(event.key)
      return
    }
    typed.current = null
    if (event.key === 'Tab') {
      // Continue the page's tab order from the trigger, even for a portal.
      closeDropdown(true)
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      moveHighlight(1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      moveHighlight(-1)
    } else if ((!searching || !searchQuery) && event.key === 'Home') {
      event.preventDefault()
      setNavigatedValue(findFirstEnabledOption(visibleFlatOptions)?.value ?? null)
    } else if ((!searching || !searchQuery) && event.key === 'End') {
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
    if (disabled || dialog || event.nativeEvent.isComposing) return
    if (open) return handlePanelKeyDown(event)
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      openDropdown('keyboard')
      if (event.key === 'ArrowUp' && !findEnabledOption(flatOptions, value)) {
        moveHighlight(-1)
      }
    } else if (isPrintableKey(event) && event.key !== ' ') {
      if (effectiveSearchable || highlightByKey(event.key)) {
        event.preventDefault()
        openDropdown('keyboard', effectiveSearchable ? event.key : '')
      }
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
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) openDropdown('keyboard', searchQuery)
      moveHighlight(event.key === 'ArrowDown' ? 1 : -1)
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
        data-dismiss-overlay
        data-highlighted={showFocus && opt.value === highlightedValue}
        disabled={opt.disabled}
        onClick={event => !opt.disabled && handleSelect(opt.value, restoreFocusOnPointerSelect || event.detail === 0)}
        role="option"
        aria-selected={opt.value === value}
      >
        {opt.icon && <span className="shrink-0">{opt.icon}</span>}
        <span className="dropdown-item-label">{opt.label}</span>
        <span className="dropdown-item-check" aria-hidden="true">
          {opt.value === value && <Check size={14} strokeWidth={2.5} />}
        </span>
      </button>
    ))
  }

  const renderGroup = (group: DropdownGroup, index: number) => {
    const pinned = group.pinned && index === 0 && !query.trim()
    return (
      <div
        key={group.label || index}
        role={group.label ? 'group' : undefined}
        aria-label={group.label}
        className={pinned ? 'dropdown-pinned-group' : undefined}
        ref={pinned ? pinnedRef : undefined}
      >
        {group.label && <div className="dropdown-label" aria-hidden>{group.label}</div>}
        {renderOptions(group.options)}
        {index < filteredOptions.options.length - 1 && <div className="dropdown-divider" aria-hidden />}
      </div>
    )
  }

  const panelStyle: React.CSSProperties = {
    position: 'fixed',
    left: panelPosition?.x ?? 0,
    top: panelPosition?.y ?? 0,
    visibility: visible ? 'visible' : 'hidden',
    maxHeight: panelPosition?.maxHeight,
    maxWidth: panelPosition?.maxWidth,
    minHeight: panelPosition?.minHeight,
    minWidth: panelPosition?.minWidth ?? minimumWidth,
    width: width === 'trigger' ? panelPosition?.triggerWidth : width === 'auto' ? 'max-content' : width,
  }

  const panelNode = open ? (
    <div
      ref={panelRef}
      className={getDropdownPanelClassName(panelClassName, hasSearchField)}
      style={panelStyle}
      role={portal && ariaLabel ? 'region' : 'group'}
      // Firefox otherwise tabs into the scroll container as it closes.
      tabIndex={-1}
      aria-label={ariaLabel}
      onKeyDown={handlePanelKeyDown}
      onScroll={event => { scrollAnchor.current = browseAnchor(event.currentTarget, highlightedRef.current) }}
    >
      {hasSearchField && (
        <div className="dropdown-search-wrap">
          <input
            ref={searchInputRef}
            className="dropdown-search-input"
            size={1}
            tabIndex={-1}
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
        tabIndex={-1}
        aria-activedescendant={effectiveSearchable ? undefined : activeOptionId}
        onMouseDown={(event) => event.preventDefault()}
      >
        {visibleFlatOptions.length ? (
          isDropdownGrouped(filteredOptions.options) ? (
            filteredOptions.options.map(renderGroup)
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
          onFocus={() => openDropdown('pointer')}
          onClick={() => {
            if (!open) openDropdown('pointer')
          }}
          onChange={(event) => {
            const nextValue = event.currentTarget.value
            onChange(nextValue)
            setNavigatedValue(null)
            openDropdown('keyboard', nextValue)
          }}
          onKeyDown={handleEditableKeyDown}
        />
      ) : (
        <button
          ref={triggerRef}
          type="button"
          className={`dropdown-trigger ${triggerClassName}`}
          data-compact-label={compactLabel}
          onClick={event => {
            if (dialog) {
              event.currentTarget.focus({ preventScroll: true })
              dialog.onClose()
            } else if (open) closeDropdown()
            else openDropdown(event.detail ? 'pointer' : 'keyboard')
          }}
          onKeyDown={handleTriggerKeyDown}
          disabled={disabled}
          title={title}
          aria-label={ariaLabel && selectedLabel ? `${ariaLabel} ${selection?.description ?? selectedLabel}` : ariaLabel}
          aria-busy={busy}
          aria-describedby={describedBy}
          aria-invalid={invalid}
          aria-haspopup={dialog ? 'dialog' : 'listbox'}
          aria-expanded={open || !!dialog}
          aria-controls={dialog?.id ?? (open ? listboxId : undefined)}
        >
          <span className="truncate">
            <CompactLabel text={selectedLabel} parts={labelParts} />
          </span>
          {selection && <span className="shrink-0" aria-hidden>{selection.suffix}</span>}
          {showChevron && (
            <ChevronDown
              aria-hidden
              size={10}
              viewBox="3 3 18 18"
              strokeWidth={2.2}
              className="disclosure-caret shrink-0 opacity-85"
            />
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
