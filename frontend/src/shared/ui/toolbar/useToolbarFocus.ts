import { useLayoutEffect, useRef, type FocusEvent } from 'react'

type ToolbarLayout = {
  isNarrow: boolean
  collapseSort: boolean
  collapseSize: boolean
  isPhone: boolean
  showSelect: boolean
}

function controlName(target: HTMLElement) {
  // useSearchFocus owns the text field, including its caret and selection.
  if (target.matches('.toolbar-search input')) return
  // React focus events from a portal still reach its toolbar.
  if (target.closest('.theme-settings-menu-panel')) return 'theme'
  if (target.closest('.toolbar-filter')) return 'filters'
  if (target.closest('.dropdown-panel[role="region"]')) return 'sort'
  if (target.matches('.toolbar-search button')) return 'clear-search'
  if (target.matches('.toolbar-shell-viewer .zoom-slider')) return 'zoom'
  if (target.matches('.toolbar-folder')) return 'folders'
  return target.closest<HTMLElement>('[data-toolbar-control]')?.dataset.toolbarControl?.replace(/^drawer-/, '')
}

function visibleControl(selector: string) {
  const element = document.querySelector<HTMLElement>(selector)
  const control = element?.matches('button, input') ? element : element?.querySelector('button')
  if (control && !control.closest('[hidden], [inert], [aria-hidden="true"]')
    && !control.matches(':disabled') && control.getClientRects().length) return control
}

function control(name: string) {
  return visibleControl(`[data-toolbar-control="${name}"]`)
}

function destination(name: string) {
  if (name === 'theme') return visibleControl('.theme-settings-menu-trigger-sidebar') ?? control('drawer-theme')
  if (name === 'clear-search') return visibleControl('.toolbar-search button') ?? control('search-toggle')
  if (name === 'search-toggle') return control('search-desktop')
  if (name === 'zoom') return visibleControl('.toolbar-shell-viewer .media-fit-button')
  return control(name) ?? control(`drawer-${name}`)
}

export function focusToolbarControl(name: string) {
  const target = destination(name) ?? control('drawer-toggle')
    ?? (name === 'theme' ? control('folders') : visibleControl('.gallery-layout [aria-pressed="true"]'))
  target?.focus({ preventScroll: true })
  if (target?.closest('.mobile-drawer')) target.scrollIntoView({ block: 'nearest' })
  return target
}

// Moving a control to a different tab position remounts it. Keep the next
// keystroke on that action, or its opener when the destination is collapsed.
export function useToolbarFocus({ isNarrow, collapseSort, collapseSize, isPhone, showSelect }: ToolbarLayout) {
  const focused = useRef<{ target: HTMLElement; name: string } | null>(null)

  function onFocusCapture({ target, relatedTarget }: FocusEvent<HTMLElement>) {
    const fromSettings = target.dataset.toolbarControl === 'folders' && relatedTarget instanceof HTMLElement
      && relatedTarget.closest('.theme-settings-menu-panel, .theme-settings-menu-root')
      && !visibleControl('.theme-settings-menu-trigger-sidebar')
    const name = fromSettings ? 'theme' : controlName(target)
    focused.current = name ? { target, name } : null
  }

  function moveFocus(name: string) {
    focused.current = null
    const next = focusToolbarControl(name)
    // Return to the original action if the user widens the window again
    // without moving away from its opener.
    if (next?.dataset.toolbarControl === 'drawer-toggle' || (name === 'theme' && next?.dataset.toolbarControl === 'folders')) {
      focused.current = { target: next, name }
    }
  }

  function onBlurCapture({ relatedTarget }: FocusEvent<HTMLElement>) {
    const last = focused.current
    if (relatedTarget || !last) {
      focused.current = null
      return
    }
    // Removing a focused node can fire blur before layout effects run. A
    // deliberate blur to the page should never reclaim focus on a later resize.
    queueMicrotask(() => {
      if (focused.current !== last) return
      // CSS can hide a slider before React sees the new media query.
      if (last.target.isConnected && !last.target.getClientRects().length && document.activeElement === document.body) {
        moveFocus(last.name)
      } else focused.current = null
    })
  }

  useLayoutEffect(() => {
    const last = focused.current
    if (!last) return
    const active = document.activeElement
    const onOpener = last.target === active && last.target.dataset.toolbarControl === 'drawer-toggle'
    if (!onOpener && (last.target.isConnected || active !== document.body)) return
    moveFocus(last.name)
  }, [isNarrow, collapseSort, collapseSize, isPhone, showSelect])

  // The rail can update in a later commit. Its ref removes inert after the
  // toolbar's layout effects, so wait for the refs before moving off the opener.
  useLayoutEffect(() => {
    const last = focused.current
    if (last?.name !== 'theme' || last.target.dataset.toolbarControl !== 'folders') return
    queueMicrotask(() => {
      if (last === focused.current && last.target === document.activeElement) {
        destination('theme')?.focus({ preventScroll: true })
      }
    })
  })

  return { onFocusCapture, onBlurCapture }
}
