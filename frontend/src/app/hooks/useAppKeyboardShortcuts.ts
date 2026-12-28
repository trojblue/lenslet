import { useEffect, useMemo, useState } from 'react'
import type { PresentedBrowseSnapshot } from './useGridPresentation'
import type { EarlierImages } from '../components/GridTopStack'
import {
  hasActiveShortcutPopup,
  isInputElement,
  isKeyboardControlTarget,
  ratingShortcutValue,
} from '../../lib/keyboard'
import type { StarRating } from '../../lib/types'
import { getParentPath } from '../../lib/paths'
import { resolveSidebarHotkeyToggle } from '../layout/sidebarLayout'
import { useLatestRef } from '../../shared/hooks/useLatestRef'

export type AppKeyboardShortcutEvent = {
  key: string
  altKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  targetIsInput: boolean
  targetIsKeyboardControl: boolean
  galleryControl: 'paging' | 'select' | null
  activeModalOpen: boolean
}

export type AppKeyboardShortcutContext = {
  viewerOpen: boolean
  compareOpen: boolean
  temporaryPanelOpen: boolean
  selectedCount: number
  mobileSelectMode: boolean
  leftOpen: boolean
  rightOpen: boolean
  searchAvailable: boolean
}

export type AppKeyboardShortcutResolution =
  | { kind: 'none' }
  | { kind: 'closeTemporaryPanel' }
  | { kind: 'toggleSidebars'; leftOpen: boolean; rightOpen: boolean }
  | { kind: 'selectAll' }
  | { kind: 'rate'; value: StarRating }
  | { kind: 'openParentFolder' }
  | { kind: 'clearSelection' }
  | { kind: 'exitMobileSelectMode' }
  | { kind: 'focusSearch' }

type LoadedGallery = Pick<PresentedBrowseSnapshot, 'membershipPaths' | 'filteredCount' | 'scopeTotal' | 'retained'>

export type UseAppKeyboardShortcutsParams = {
  current: string
  gallery: LoadedGallery
  closeTemporaryPanel?: () => void
  earlierImages?: Pick<EarlierImages, 'offset' | 'loadingPrevious'> | null
  canSelectAll: boolean
  onRate?: (value: StarRating) => void
  hasMore: boolean
  loadingMore: boolean
  selectedPaths: readonly string[]
  viewerOpen: boolean
  compareOpen: boolean
  mobileSelectMode: boolean
  leftOpen: boolean
  rightOpen: boolean
  openFolder: (path: string) => void
  setSelectedPaths: (paths: string[]) => void
  setLeftOpen: (open: boolean) => void
  setRightOpen: (open: boolean) => void
  setMobileSelectMode: (open: boolean) => void
  focusSearch?: () => void
}

const NO_SHORTCUT: AppKeyboardShortcutResolution = { kind: 'none' }

export function resolveAppKeyboardShortcut(
  event: AppKeyboardShortcutEvent,
  context: AppKeyboardShortcutContext,
): AppKeyboardShortcutResolution {
  if (context.compareOpen || event.activeModalOpen) return NO_SHORTCUT

  // Clicking a panel heading can put focus on the body. The panel still
  // covers the gallery or viewer and owns Escape after its popups dismiss.
  if (context.temporaryPanelOpen && event.key === 'Escape') return { kind: 'closeTemporaryPanel' }
  const normalizedKey = event.key.toLowerCase()
  const hasPlatformShortcutModifier = event.ctrlKey || event.metaKey
  const hasPlainPlatformShortcut = hasPlatformShortcutModifier && !event.altKey && !event.shiftKey

  if (
    hasPlatformShortcutModifier
    && !event.shiftKey
    && normalizedKey === 'b'
    && !event.targetIsInput
  ) {
    const next = resolveSidebarHotkeyToggle({
      leftContentOpen: context.leftOpen,
      rightOpen: context.rightOpen,
      altKey: event.altKey,
    })
    return {
      kind: 'toggleSidebars',
      leftOpen: next.leftContentOpen,
      rightOpen: next.rightOpen,
    }
  }

  // The viewer shares both panel controls, but owns its own photo shortcuts.
  if (context.viewerOpen || context.temporaryPanelOpen) return NO_SHORTCUT

  // Paging and Select keep focus. Only the pressed Select toggle also
  // owns Escape, so other toolbar buttons can't clear or rate photos.
  const selecting = event.galleryControl === 'select' && context.mobileSelectMode
  if (hasPlainPlatformShortcut && normalizedKey === 'a' && !event.targetIsInput
    && (!event.targetIsKeyboardControl || event.galleryControl === 'paging' || selecting)) {
    return { kind: 'selectAll' }
  }
  if (event.targetIsKeyboardControl && !(selecting && event.key === 'Escape')) return NO_SHORTCUT

  const rating = ratingShortcutValue(event)
  if (context.selectedCount && rating !== undefined) return { kind: 'rate', value: rating }

  if (event.altKey || event.ctrlKey || event.metaKey) return NO_SHORTCUT

  if (event.key === 'Backspace' || event.key === 'Delete') {
    return { kind: 'openParentFolder' }
  }
  if (event.key === 'Escape') {
    if (context.selectedCount) return { kind: 'clearSelection' }
    if (context.mobileSelectMode) return { kind: 'exitMobileSelectMode' }
    return NO_SHORTCUT
  }
  if (event.key === '/' && context.searchAvailable) return { kind: 'focusSearch' }

  return NO_SHORTCUT
}

function keyboardEventSnapshot(event: KeyboardEvent): AppKeyboardShortcutEvent {
  const button = event.target instanceof HTMLButtonElement ? event.target : null
  return {
    key: event.key,
    altKey: event.altKey,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    shiftKey: event.shiftKey,
    targetIsInput: isInputElement(event.target),
    targetIsKeyboardControl: isKeyboardControlTarget(event.target),
    galleryControl: button?.dataset.toolbarControl === 'select' ? 'select'
      : button?.closest('[data-gallery-range]') ? 'paging' : null,
    activeModalOpen: hasActiveShortcutPopup(),
  }
}

function shortcutContextSnapshot(
  params: UseAppKeyboardShortcutsParams,
): AppKeyboardShortcutContext {
  return {
    viewerOpen: params.viewerOpen,
    compareOpen: params.compareOpen,
    temporaryPanelOpen: !!params.closeTemporaryPanel,
    selectedCount: params.selectedPaths.length,
    mobileSelectMode: params.mobileSelectMode,
    leftOpen: params.leftOpen,
    rightOpen: params.rightOpen,
    searchAvailable: !!params.focusSearch,
  }
}

export function partialSelectionMessage(
  selection: readonly string[] | null,
  { gallery, selectedPaths, earlierImages, hasMore, loadingMore }: Pick<
    UseAppKeyboardShortcutsParams, 'gallery' | 'selectedPaths' | 'earlierImages' | 'hasMore' | 'loadingMore'
  >,
): string | null {
  if (!selection || selection !== selectedPaths) return null
  const { filteredCount, scopeTotal, membershipPaths } = gallery
  const count = selectedPaths.length
  if (!count || !filteredCount || count >= filteredCount || count > membershipPaths.length) return null
  // Earlier pages can move the selected block down. A different sort can
  // move it off the page entirely, even when the selected count is unchanged.
  if (selection !== membershipPaths) {
    const start = membershipPaths.indexOf(selection[0])
    if (start < 0 || selection.some((path, i) => path !== membershipPaths[start + i])) return null
  }
  const unit = scopeTotal != null && filteredCount < scopeTotal ? 'matches' : 'items'
  const summary = `Selected ${count.toLocaleString()} of ${filteredCount.toLocaleString()} ${unit}.`
  const added = membershipPaths.length - count
  if (added > 0) return `${summary} Select again for ${added.toLocaleString()} more.`
  const hasEarlier = (earlierImages?.offset ?? 0) > 0
  if (!gallery.retained && !hasEarlier && !hasMore) return null
  if (!gallery.retained && (loadingMore || earlierImages?.loadingPrevious)) {
    return `${summary} Select again after loading.`
  }
  if (hasEarlier) return `${summary} Load more, then select again.`
  return `${summary} Scroll to load more, then select again.`
}

export function useAppKeyboardShortcuts(params: UseAppKeyboardShortcutsParams) {
  const paramsRef = useLatestRef(params)
  const [partial, setPartial] = useState<string[] | null>(null)
  const { selectedPaths, hasMore, loadingMore } = params
  const { offset = 0, loadingPrevious = false } = params.earlierImages ?? {}
  const { membershipPaths, filteredCount, scopeTotal, retained } = params.gallery
  const message = useMemo(() => partialSelectionMessage(partial, {
    gallery: { membershipPaths, filteredCount, scopeTotal, retained },
    selectedPaths, earlierImages: { offset, loadingPrevious }, hasMore, loadingMore,
  }), [partial, membershipPaths, filteredCount, scopeTotal, retained, selectedPaths, offset, loadingPrevious, hasMore, loadingMore])
  useEffect(() => {
    if (partial && !message) setPartial(null)
  }, [message, partial])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return
      const state = paramsRef.current
      const resolution = resolveAppKeyboardShortcut(
        keyboardEventSnapshot(event),
        shortcutContextSnapshot(state),
      )

      if (resolution.kind === 'none' || (resolution.kind === 'rate' && !state.onRate)) return
      event.preventDefault()

      if (resolution.kind === 'closeTemporaryPanel') {
        state.closeTemporaryPanel?.()
      } else if (resolution.kind === 'toggleSidebars') {
        if (event.repeat) return
        if (resolution.leftOpen !== state.leftOpen) state.setLeftOpen(resolution.leftOpen)
        if (resolution.rightOpen !== state.rightOpen) state.setRightOpen(resolution.rightOpen)
      } else if (resolution.kind === 'rate') {
        if (!event.repeat && state.canSelectAll) state.onRate?.(resolution.value)
      } else if (resolution.kind === 'selectAll') {
        // Consume the shortcut without targeting a retained or unresolved grid.
        const paths = state.gallery.membershipPaths
        if (event.repeat || !state.canSelectAll || !paths.length) return
        state.setSelectedPaths(paths)
        setPartial(state.hasMore || state.earlierImages?.offset ? paths : null)
      } else if (resolution.kind === 'openParentFolder') {
        state.openFolder(getParentPath(state.current))
      } else if (resolution.kind === 'clearSelection') {
        if (!state.gallery.retained) state.setSelectedPaths([])
      } else if (resolution.kind === 'exitMobileSelectMode') {
        if (!state.gallery.retained) state.setMobileSelectMode(false)
      } else if (resolution.kind === 'focusSearch') {
        state.focusSearch?.()
      }
    }

    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [paramsRef])

  return message ? { message, dismiss: () => setPartial(null) } : null
}
