import { ChevronDown, Settings, X } from 'lucide-react'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { usePopoverDismiss } from '../hooks/usePopoverDismiss'
import { focusToolbarControl } from './toolbar/useToolbarFocus'
import { originalMediaAllowsDirect } from '../../features/media/originalImageResource'
import SettingsSource from './SettingsSource'
import SettingsDetails from './SettingsDetails'
import GalleryShortcuts from './GalleryShortcuts'
import { THEME_PRESETS, resolveThemePresetId, type ThemePresetId } from '../../theme/runtime'
import type {
  CompareOrderMode,
  LaunchSessionPayload,
  TableLaunchStatusPayload,
  TableSourceColumnOption,
  TableSourceColumnsPayload,
} from '../../lib/types'
import Dropdown from './Dropdown'
import {
  MENU_VIEWPORT_MARGIN_PX as VIEWPORT_PADDING,
  clampMenuPosition,
  type AnchorRectLike,
  getVisibleViewportBounds,
  subscribeVisibleViewportChanges,
  type ViewportBounds,
} from '../../lib/menuPosition'
import './settings.css'

export type ThemeSettingsMenuPlacement = 'sidebar' | 'mobile'
export const IMAGE_COLUMN_SWITCHING = 'Switching image column…'

type SourceColumnLoad = {
  value: string
  pending: boolean
  retry: () => void
}

export type GallerySettings = {
  value: ThemePresetId
  canWrite?: boolean
  onChange: (themeId: ThemePresetId) => void
  compactCaptions?: boolean
  onCompactCaptionsChange?: (enabled: boolean) => void
  showMagnifier?: boolean
  onShowMagnifierChange?: (enabled: boolean) => void
  compressedPreviews?: boolean
  onCompressedPreviewsChange?: (enabled: boolean) => void
  preloadThumbnails?: boolean
  onPreloadThumbnailsChange?: (enabled: boolean) => void
  autoloadImageMetadata?: boolean
  onAutoloadImageMetadataChange?: (enabled: boolean) => void
  compareOrderMode?: CompareOrderMode
  onCompareOrderModeChange?: (mode: CompareOrderMode) => void
  proxyHttpOriginals?: boolean
  onProxyHttpOriginalsChange?: (enabled: boolean) => void
  sourceColumns?: TableSourceColumnsPayload | null
  sourceColumnLoad?: SourceColumnLoad
  tableLaunchStatus?: TableLaunchStatusPayload | null
  launchSession?: LaunchSessionPayload | null
  sourceColumnSwitching?: boolean
  sourceColumnError?: string | null
  onSourceColumnStatusVisibilityChange?: (shown: boolean) => void
  onSourceColumnChange?: (sourceColumn: string) => void
}

export type SourceColumnMenuState = {
  enabled: boolean
  selectedSourceColumn: string
  selectedSourceStatus: TableSourceColumnOption | null
}

type ThemeMenuPanelLayout = {
  placement: ThemeSettingsMenuPlacement
  anchorRect: AnchorRectLike
  viewport: ViewportBounds
}

const THEME_OPTIONS = Object.values(THEME_PRESETS)
const PANEL_WIDTH = 310
const SIDEBAR_PANEL_GAP = 10
const MOBILE_PANEL_GAP = 8
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

export function getThemeMenuPanelPosition({ placement, anchorRect, viewport }: ThemeMenuPanelLayout) {
  const width = Math.min(PANEL_WIDTH, Math.max(1, viewport.width - VIEWPORT_PADDING * 2))
  const maxHeight = getThemeMenuPanelMaxHeight(placement, anchorRect, viewport)
  const { x } = clampMenuPosition({
    x: placement === 'sidebar' ? anchorRect.right + SIDEBAR_PANEL_GAP : anchorRect.left,
    y: viewport.top + VIEWPORT_PADDING,
    menuWidth: width,
    menuHeight: maxHeight,
    viewport,
  })
  // The panel grows up from this edge, including during a disclosure's first paint.
  return { left: x, bottomEdge: viewport.top + VIEWPORT_PADDING + maxHeight, width, maxHeight }
}

export function getThemeMenuPanelMaxHeight(
  placement: ThemeSettingsMenuPlacement,
  anchorRect: AnchorRectLike,
  viewport: ViewportBounds,
): number {
  const anchoredBottom = placement === 'sidebar'
    ? anchorRect.bottom
    : anchorRect.top - MOBILE_PANEL_GAP
  const available = Math.max(1, viewport.height - VIEWPORT_PADDING * 2)
  const anchored = anchoredBottom - viewport.top - VIEWPORT_PADDING
  // In landscape the open controls drawer can occupy most of the viewport.
  // Let settings overlap its trigger and keep the panel close button visible.
  return anchored < 250 ? available : Math.min(available, anchored)
}

export function resolveThemeMenuSelection(value: string | null | undefined): ThemePresetId {
  return resolveThemePresetId(value)
}

export function resolveSourceColumnMenuState(
  sourceColumns?: TableSourceColumnsPayload | null,
): SourceColumnMenuState {
  const selectedSourceColumn = sourceColumns?.current ?? ''
  return {
    enabled: sourceColumns?.enabled === true && sourceColumns.columns.length > 0,
    selectedSourceColumn,
    selectedSourceStatus: sourceColumns?.columns.find((column) => column.name === selectedSourceColumn) ?? null,
  }
}

function SettingSwitch({ label, checked, onChange }: {
  label: string
  checked: boolean
  onChange: (value: boolean) => void
}) {
  return (
    <button
      type="button"
      className="setting-switch"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
    >
      {label}
      <span aria-hidden />
    </button>
  )
}

function getTriggerClassName(placement: ThemeSettingsMenuPlacement): string {
  if (placement === 'sidebar') {
    return 'theme-settings-menu-trigger-sidebar rail-button'
  }
  return 'theme-settings-menu-trigger-mobile mobile-pill mobile-pill-icon'
}

export function ImageColumnSetting({ value: selected, columns, onChange, switching, error, load, onStatusVisibilityChange }: {
  value: string
  columns: TableSourceColumnOption[]
  onChange: (column: string) => void
  switching: boolean
  error: string | null
  load?: SourceColumnLoad
  onStatusVisibilityChange?: (shown: boolean) => void
}) {
  const id = useId()
  const row = useRef<HTMLDivElement>(null)
  const feedbackButton = useRef<HTMLButtonElement | null>(null)
  const [expanded, setExpanded] = useState(false)
  const value = load?.value ?? selected
  const options = useMemo(() => columns.map(({ name }) => ({ value: name, label: name })), [columns])
  const changeFeedback = switching || !!error
  const describedBy = changeFeedback || load ? id : undefined
  const impactId = !describedBy && columns.length > 1 ? `${id}-impact` : undefined
  const status = load
    ? load.pending ? 'Loading image columns…' : 'Couldn’t load image columns.'
    : switching ? IMAGE_COLUMN_SWITCHING : error

  useIsomorphicLayoutEffect(() => {
    if (!changeFeedback || !onStatusVisibilityChange) return
    onStatusVisibilityChange(true)
    return () => onStatusVisibilityChange(false)
  }, [changeFeedback, onStatusVisibilityChange])

  // A peer can resolve an error while its action is focused.
  const keepColumnFocus = useCallback((button: HTMLButtonElement | null) => {
    if (!button && feedbackButton.current === document.activeElement) row.current?.focus({ preventScroll: true })
    feedbackButton.current = button
  }, [])

  useIsomorphicLayoutEffect(() => {
    if (expanded) row.current?.scrollIntoView({ block: 'nearest' })
    if (!describedBy && row.current === document.activeElement) {
      row.current?.querySelector<HTMLButtonElement>('[aria-haspopup="listbox"]')?.focus({ preventScroll: true })
    }
  }, [expanded, describedBy])

  return (
    <div ref={row} className="settings-column" role="group" tabIndex={-1} aria-describedby={describedBy}>
      <div className="settings-column-heading">
        <div className="settings-column-label">
          <span>Image column</span>
          {impactId && <span id={impactId}>Resets everyone’s view</span>}
          {load?.pending && <span aria-hidden>Loading…</span>}
          {load && !load.pending && (
            <button ref={keepColumnFocus} type="button" aria-describedby={id} onClick={load.retry}>
              Load failed. <span className="underline">Retry</span>
            </button>
          )}
          {switching && <span aria-hidden>Switching…</span>}
          {error && (
            <button ref={keepColumnFocus} type="button" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}>
              Change failed <ChevronDown className="disclosure-caret" size={15} aria-hidden />
            </button>
          )}
        </div>
      </div>
      <span id={id} role="status" className={expanded && error ? 'settings-column-error' : 'sr-only'}>
        {status}
      </span>
      <Dropdown
        value={value}
        onChange={onChange}
        options={options}
        aria-label="Image column"
        aria-busy={switching || load?.pending || undefined}
        aria-describedby={describedBy ?? impactId}
        title={value || 'Image column'}
        disabled={switching || !!load}
        triggerClassName="justify-between"
        width="trigger"
        searchable="auto"
        searchPlaceholder="Search columns…"
        emptyMessage="No matching columns"
        portal={false}
      />
    </div>
  )
}

export default function ThemeSettingsMenu({
  value,
  canWrite = false,
  onChange,
  placement,
  compactCaptions = false,
  onCompactCaptionsChange,
  showMagnifier = true,
  onShowMagnifierChange,
  compressedPreviews = false,
  onCompressedPreviewsChange,
  preloadThumbnails = false,
  onPreloadThumbnailsChange,
  autoloadImageMetadata = true,
  onAutoloadImageMetadataChange,
  compareOrderMode = 'selection',
  onCompareOrderModeChange,
  proxyHttpOriginals = false,
  onProxyHttpOriginalsChange,
  sourceColumns = null,
  sourceColumnLoad,
  tableLaunchStatus = null,
  launchSession = null,
  sourceColumnSwitching = false,
  sourceColumnError = null,
  onSourceColumnStatusVisibilityChange,
  onSourceColumnChange,
}: GallerySettings & { placement: ThemeSettingsMenuPlacement }): JSX.Element {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const [panelPosition, setPanelPosition] = useState<ReturnType<typeof getThemeMenuPanelPosition> | null>(null)
  const selectedThemeId = resolveThemeMenuSelection(value)
  const selectedTheme = THEME_PRESETS[selectedThemeId]
  const panelId = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const sourceColumnState = resolveSourceColumnMenuState(sourceColumns)
  const { selectedSourceColumn, selectedSourceStatus } = sourceColumnState
  const activeColumn = selectedSourceColumn || tableLaunchStatus?.source_column
  const allowProxy = activeColumn === tableLaunchStatus?.source_column
    && originalMediaAllowsDirect(tableLaunchStatus?.original_media_policy)

  useIsomorphicLayoutEffect(() => {
    if (!rootRef.current?.closest('[hidden], [inert]')) return
    const active = document.activeElement
    if (rootRef.current.contains(active) || panelRef.current?.contains(active)) focusToolbarControl('theme')
    if (open) setOpen(false)
  })

  const updatePanelPosition = useCallback(() => {
    if (!open || typeof window === 'undefined') return
    const element = rootRef.current
    if (!element) return
    const next = getThemeMenuPanelPosition({
      placement,
      anchorRect: element.getBoundingClientRect(),
      viewport: getVisibleViewportBounds(),
    })
    setPanelPosition((prev) => (
      prev?.left === next.left && prev.bottomEdge === next.bottomEdge
        && prev.width === next.width && prev.maxHeight === next.maxHeight ? prev : next
    ))
  }, [open, placement])

  useIsomorphicLayoutEffect(() => {
    if (!open) {
      setPanelPosition(null)
      return
    }
    updatePanelPosition()
    return subscribeVisibleViewportChanges(updatePanelPosition)
  }, [open, updatePanelPosition])

  usePopoverDismiss(open, rootRef, () => setOpen(false), panelRef)

  function dismiss() {
    setOpen(false)
    trigger.current?.focus({ preventScroll: true })
  }

  function handlePanelTab(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'Tab' || event.defaultPrevented) return
    // The portaled panel lives at the end of the document. Resume the page's
    // tab order at its trigger when leaving the first or last visible control.
    const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button, summary, textarea'))
      .filter(control => control.tabIndex >= 0 && !control.matches(':disabled') && control.getClientRects().length)
    const edge = event.shiftKey ? controls[0] : controls[controls.length - 1]
    if (event.target !== edge) return
    if (event.shiftKey) event.preventDefault()
    dismiss()
  }

  const visible = open && panelPosition !== null
  useIsomorphicLayoutEffect(() => {
    const panel = panelRef.current
    if (!visible || !panel) return
    const focused = document.activeElement
    if (focused instanceof HTMLElement && panel.contains(focused)) {
      // Pinch zoom can move the focused control below the panel's scrollport.
      if (!focused.closest('.dropdown-panel')) focused.scrollIntoView({ block: 'nearest' })
      return
    }
    const initial = panel.querySelector<HTMLElement>('.settings-column[aria-describedby]')
      ?? panel.querySelector<HTMLButtonElement>('[aria-pressed="true"]')
    initial?.focus({ preventScroll: true })
    initial?.scrollIntoView({ block: 'nearest' })
  }, [visible, panelPosition?.width, panelPosition?.maxHeight])

  const triggerTitle = `Settings (${selectedTheme.label})`

  const panelNode = visible ? (
    <div
      ref={panelRef}
      id={panelId}
      className="theme-settings-menu-panel scrollbar-thin"
      role="dialog"
      aria-label="Settings"
      onKeyDown={handlePanelTab}
      style={{
        left: panelPosition.left,
        bottom: window.innerHeight - panelPosition.bottomEdge,
        width: panelPosition.width,
        maxHeight: panelPosition.maxHeight,
      }}
    >
      <div className="settings-heading">
        <h2>Settings</h2>
        <button type="button" className="btn btn-icon btn-ghost" onClick={dismiss} aria-label="Close settings" data-dismiss-overlay>
          <X size={17} aria-hidden />
        </button>
      </div>
      <fieldset className="settings-theme">
        <legend>Theme</legend>
        <div className="settings-theme-options">
          {THEME_OPTIONS.map(({ id, accent, label }) => (
            <button
              key={id}
              type="button"
              aria-pressed={id === selectedThemeId}
              onClick={() => onChange(id)}
            >
              <span style={{ backgroundColor: accent }} aria-hidden />
              {label}
            </button>
          ))}
        </div>
      </fieldset>
      {onCompactCaptionsChange && (
        <SettingSwitch label="Single-line captions" checked={compactCaptions} onChange={onCompactCaptionsChange} />
      )}
      {onShowMagnifierChange && (
        <SettingSwitch label="Show magnifier" checked={showMagnifier} onChange={onShowMagnifierChange} />
      )}
      {onPreloadThumbnailsChange && (
        <SettingSwitch label="Preload local thumbnails" checked={preloadThumbnails} onChange={onPreloadThumbnailsChange} />
      )}
      {onCompressedPreviewsChange && (
        <SettingSwitch label="Use compressed previews" checked={compressedPreviews} onChange={onCompressedPreviewsChange} />
      )}
      {onAutoloadImageMetadataChange && (
        <SettingSwitch label="Load metadata automatically" checked={autoloadImageMetadata} onChange={onAutoloadImageMetadataChange} />
      )}
      {onCompareOrderModeChange && (
        <SettingSwitch
          label="Compare in selection order"
          checked={compareOrderMode === 'selection'}
          onChange={(enabled) => onCompareOrderModeChange(enabled ? 'selection' : 'gallery')}
        />
      )}
      {allowProxy && onProxyHttpOriginalsChange && (
        <SettingSwitch label="Load web images via Lenslet" checked={proxyHttpOriginals} onChange={onProxyHttpOriginalsChange} />
      )}
      {(sourceColumnState.enabled || sourceColumnLoad) && onSourceColumnChange && (
        <ImageColumnSetting
          value={selectedSourceColumn}
          columns={sourceColumns?.columns ?? []}
          load={sourceColumnLoad}
          switching={sourceColumnSwitching}
          error={sourceColumnError}
          onStatusVisibilityChange={onSourceColumnStatusVisibilityChange}
          onChange={(nextColumn) => {
            onSourceColumnChange(nextColumn)
            dismiss()
          }}
        />
      )}
      <SettingsSource
        launchSession={launchSession}
        status={tableLaunchStatus}
        column={selectedSourceStatus}
        activeColumn={activeColumn}
      />
      <SettingsDetails label="Keyboard shortcuts">
        <GalleryShortcuts canWrite={canWrite} />
      </SettingsDetails>
    </div>
  ) : null

  return (
    <div ref={rootRef} className="theme-settings-menu-root relative">
      <button
        type="button"
        className={getTriggerClassName(placement)}
        aria-label={triggerTitle}
        title={triggerTitle}
        aria-expanded={open}
        aria-busy={sourceColumnSwitching || undefined}
        ref={trigger}
        aria-controls={open ? panelId : undefined}
        aria-haspopup="dialog"
        onClick={() => setOpen(!open)}
      >
        {placement === 'sidebar' ? (
          <Settings size={20} strokeWidth={1.8} aria-hidden />
        ) : (
          <>
            <span
              className="theme-settings-trigger-swatch"
              style={{ backgroundColor: selectedTheme.accent }}
              aria-hidden="true"
            />
            <span>Settings</span>
          </>
        )}
      </button>
      {panelNode && typeof document !== 'undefined'
        ? createPortal(panelNode, document.body)
        : panelNode}
    </div>
  )
}
