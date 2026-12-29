import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { hasActiveShortcutPopup, hasShortcutModifier, isInputElement } from '../../lib/keyboard'
import { lastFocusableElement } from '../../shared/hooks/useModalFocusTrap'
import { useViewportSize } from '../hooks/useViewportSize'
import { RESPONSIVE_LAYOUT_CONSTANTS as sizes } from './responsiveLayoutPolicy'

type Side = 'left' | 'right'
type PanelFocus = { side: Side; control: HTMLElement; keepOpen: boolean }

function panelLayout(width: number, height: number) {
  const minDocked = sizes.centerMinWidthByMode.narrow + sizes.rightInspectorMinUsableWidth
  if (width < minDocked || height <= sizes.shortHeightMax) return 'compact'
  return width <= sizes.narrowMaxWidth ? 'single' : 'docked'
}

// A popup can own focus outside its pane. Keep the opener visible without
// taking focus from a folder command, dropdown list or search field.
function panelOrigin(control: Element | null) {
  const popup = control?.closest('.dropdown-panel')
  if (!popup) return control
  if (popup.matches('.context-menu-panel')) {
    return document.querySelector('.tree-row:has(.tree-row-action-btn[aria-expanded="true"])')
  }
  const listId = popup.querySelector('[role="listbox"]')?.id
  if (!listId) return control
  return document.querySelector(`[aria-haspopup="listbox"][aria-controls="${CSS.escape(listId)}"]`) ?? control
}

function activePanelControl(action: 'resize' | 'toggle'): PanelFocus | null {
  const control = document.activeElement
  if (!(control instanceof HTMLElement)) return null
  const origin = panelOrigin(control)
  const side = origin?.closest<HTMLElement>('.sidebar-pane')?.dataset.side
  if (side !== 'left' && side !== 'right') return null
  // Editors and keyboard users working inside a pane need it to stay open.
  // A previous mouse click, collapsed rail or resize handle can fall back
  // to the toolbar without bringing a panel over the photos.
  const workingInPanel = origin !== control || isInputElement(control) || control.matches(':focus-visible')
  const keepOpen = action === 'resize' && workingInPanel
    && !origin?.closest('.sidebar-close, .sidebar-resize-handle, [data-left-content-open="false"]')
  return { side, control, keepOpen }
}

function panelButton(side: Side) {
  return document.querySelector<HTMLElement>(`button[aria-controls="sidebar-${side}"]`)
}

// The panel is last in the document. Tab out to the toolbar so Escape
// remains available. Only reverse that jump while the button has focus.
function linkPanelToToolbar(pane: HTMLElement, side: Side) {
  let from: HTMLElement | null = null
  const clear = () => { from = null }
  const onTab = (event: KeyboardEvent) => {
    if (event.key !== 'Tab' || event.defaultPrevented || event.isComposing || hasShortcutModifier(event)) return
    const button = panelButton(side)
    if (!button?.getClientRects().length || hasActiveShortcutPopup()) return
    if (event.shiftKey) {
      if (event.target !== button || !from || !pane.contains(from)) return
      event.preventDefault()
      from.focus()
    } else if (event.target instanceof HTMLElement && pane.contains(event.target)
      && event.target === lastFocusableElement(pane)) {
      event.preventDefault()
      from = event.target
      button.focus({ preventScroll: true })
      button.addEventListener('blur', clear, { once: true })
    }
  }
  document.addEventListener('keydown', onTab)
  return () => {
    document.removeEventListener('keydown', onTab)
    panelButton(side)?.removeEventListener('blur', clear)
  }
}

// A temporary panel must never rewrite the user's docked layout.
export function usePanelVisibility(
  preferences: { leftOpen?: boolean; rightOpen?: boolean },
  closeControls: (open: boolean) => void,
  startInTool: boolean,
  startOnImages: boolean,
) {
  // Hiding a focused control even briefly can commit a draft or send the
  // next Space to the gallery. Keep its pane visible in the same update.
  const pendingFocus = useRef<PanelFocus | null>(null)
  const keepPanelFocus = useCallback((width: number, height: number) => {
    const focus = activePanelControl('resize')
    pendingFocus.current = focus
    const side = focus?.keepOpen ? focus.side : null
    const next = panelLayout(width, height)
    setFocusedDock(next === 'docked' ? side : null)
    if (!side) return
    closeControls(false)
    if (next === 'compact') {
      setTemporary(side)
    } else {
      returnFocus.current = null
      if (next === 'single') setSingleSide(side)
    }
  }, [closeControls])
  const { viewportWidth: width, viewportHeight: height } = useViewportSize(keepPanelFocus)
  const layout = panelLayout(width, height)
  const compact = layout === 'compact'
  // A split desktop window has room for one tool next to the image. Switching tools
  // here must not close either of the user's full-width panels.
  const single = layout === 'single'
  const [singleSide, setSingleSide] = useState<Side | null>(startInTool ? 'left' : null)
  // A shared tool can open beside the gallery without pinning the pane in
  // unrelated workspaces. Only a deliberate dock change updates storage.
  const [linkedLeft, setLinkedLeft] = useState(startInTool)
  const [leftPreference, setDockedLeft] = useState(preferences.leftOpen)
  const [rightPreference, setDockedRight] = useState(preferences.rightOpen)
  const [focusedDock, setFocusedDock] = useState<Side | null>(null)
  // Leave at least half the default workspace for images. Opening the
  // Inspector can fold the automatic folder pane, never a pinned one.
  const dockedRight = rightPreference ?? width > sizes.tabletMaxWidth
  const bothFit = width >= 2 * (sizes.leftContentMinWidth + sizes.rightInspectorMinUsableWidth)
  const dockedLeft = linkedLeft || (leftPreference ?? (!dockedRight || bothFit))
  // Keep the requested tool selected without covering a linked image or
  // search result on a screen that can only show one surface at a time.
  const [temporary, setTemporary] = useState<Side | null>(() => compact && startInTool && !startOnImages ? 'left' : null)
  const returnFocus = useRef<{ side: Side; opener: HTMLElement | null } | null>(null)
  const panel = compact ? temporary : null

  // Closing a pane or opening its sibling can hide the focused control.
  // Leave visible rail buttons and any deliberate focus change alone.
  useLayoutEffect(() => {
    const focus = pendingFocus.current
    if (!focus) return
    pendingFocus.current = null
    const active = document.activeElement
    if (active === focus.control && !active.closest('[inert], [hidden]') && active.getClientRects().length) {
      if (focus.keepOpen) {
        const origin = panelOrigin(active)
        const nearest = { block: 'nearest', inline: 'nearest' } as const
        if (origin !== active) origin?.scrollIntoView(nearest)
        active.scrollIntoView(nearest)
      }
    } else if (active === document.body || active === focus.control) {
      panelButton(focus.side)?.focus({ preventScroll: true })
    }
  })

  const closePanel = useCallback(() => setTemporary(null), [])
  const showPanel = useCallback((side: Side) => {
    const active = document.activeElement
    const opener = active instanceof HTMLElement && active !== document.body ? active : null
    returnFocus.current = { side, opener }
    closeControls(false)
    setTemporary(side)
  }, [closeControls])
  const setSide = useCallback((side: Side, open: boolean) => {
    if (compact) {
      if (open) showPanel(side)
      else closePanel()
      return
    }
    pendingFocus.current = activePanelControl('toggle')
    if (single) {
      if (open) closeControls(false)
      setSingleSide(previous => open ? side : previous === side ? null : previous)
    } else {
      setFocusedDock(previous => previous === side ? null : previous)
      if (side === 'left') {
        setLinkedLeft(false)
        setDockedLeft(open)
      } else setDockedRight(open)
    }
  }, [compact, single, closeControls, showPanel, closePanel])
  const setLeftOpen = useCallback((open: boolean) => setSide('left', open), [setSide])
  const restoreLeftPanel = useCallback((open: boolean) => {
    if (layout !== 'docked') return setSide('left', open)
    pendingFocus.current = activePanelControl('toggle')
    setLinkedLeft(open)
  }, [layout, setSide])
  const setRightOpen = useCallback((open: boolean) => setSide('right', open), [setSide])

  useLayoutEffect(() => {
    if (panel) {
      // A shared link or resize can open a pane without a previous trigger.
      returnFocus.current ??= { side: panel, opener: null }
      // An explicit action can already have focused its target inside the
      // newly opened panel, such as a failed edit in the Inspector.
      const pane = document.getElementById(`sidebar-${panel}`)
      if (!pane?.contains(panelOrigin(document.activeElement))) {
        pane?.querySelector<HTMLButtonElement>('.sidebar-close')?.focus({ preventScroll: true })
      }
      if (pane) return linkPanelToToolbar(pane, panel)
    } else if (temporary) {
      closePanel()
    } else if (returnFocus.current) {
      const { opener, side } = returnFocus.current
      returnFocus.current = null
      // A notice or menu may disappear as part of opening the panel.
      const target = opener?.getClientRects().length ? opener
        : panelButton(side)
          ?? document.querySelector<HTMLElement>('[data-toolbar-control="drawer-toggle"]')
      target?.focus({ preventScroll: true })
    }
  }, [closePanel, panel, temporary])

  return {
    viewportWidth: width,
    viewportHeight: height,
    compact,
    panel,
    closePanel,
    dockedLeft,
    dockedRight,
    leftPreference,
    rightPreference,
    leftOpen: compact ? panel === 'left' : single ? singleSide === 'left' : dockedLeft || focusedDock === 'left',
    rightOpen: compact ? panel === 'right' : single ? singleSide === 'right' : dockedRight || focusedDock === 'right',
    setLeftOpen,
    restoreLeftPanel,
    setRightOpen,
  }
}
