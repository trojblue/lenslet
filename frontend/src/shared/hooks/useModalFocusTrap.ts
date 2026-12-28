import {
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useCallback,
  useLayoutEffect,
} from 'react'
import { useLatestRef } from './useLatestRef'

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button',
  'input',
  'select',
  'textarea',
  'summary',
  '[tabindex]',
].join(',')

export type ModalFocusTarget = {
  disabled?: boolean
  tabIndex?: number
  ariaHidden?: boolean
  rendered?: boolean
  visible?: boolean
}

type RestorableFocusTarget = {
  isConnected?: boolean
}

export function isModalFocusTargetEnabled(target: ModalFocusTarget): boolean {
  if (target.disabled) return false
  if (target.ariaHidden) return false
  if (target.rendered === false) return false
  if (target.visible === false) return false
  return (target.tabIndex ?? 0) >= 0
}

export function chooseInitialModalFocusTarget<T extends ModalFocusTarget>(
  targets: readonly T[],
  fallback: T,
): T {
  return targets.find(isModalFocusTargetEnabled) ?? fallback
}

function isFocusableElementEnabled(element: HTMLElement): boolean {
  const style = window.getComputedStyle(element)
  return isModalFocusTargetEnabled({
    disabled: 'disabled' in element && Boolean(element.disabled),
    tabIndex: element.tabIndex,
    ariaHidden: element.getAttribute('aria-hidden') === 'true',
    rendered: element.getClientRects().length > 0,
    visible: style.display !== 'none' && style.visibility !== 'hidden',
  })
}

function chooseInitialModalElement(
  targets: readonly HTMLElement[],
  fallback: HTMLElement,
): HTMLElement {
  return targets.find(isFocusableElementEnabled) ?? fallback
}

export function resolveModalTabTarget<T>(
  focusableTargets: readonly T[],
  activeTarget: T | null,
  shiftKey: boolean,
): T | null {
  if (focusableTargets.length === 0) return null
  const activeIndex = activeTarget == null ? -1 : focusableTargets.indexOf(activeTarget)
  if (activeIndex === -1) return shiftKey ? focusableTargets[focusableTargets.length - 1] : focusableTargets[0]
  if (shiftKey && activeIndex === 0) return focusableTargets[focusableTargets.length - 1]
  if (!shiftKey && activeIndex === focusableTargets.length - 1) return focusableTargets[0]
  return null
}

export function isModalEscapeKey(key: string): boolean {
  return key === 'Escape'
}

export function chooseRestoreFocusTarget<T extends RestorableFocusTarget>(
  target: T | null,
  fallback: T | null,
): T | null {
  if (target && target.isConnected !== false) return target
  if (fallback && fallback.isConnected !== false) return fallback
  return null
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
    .filter(isFocusableElementEnabled)
}

export function lastFocusableElement(container: HTMLElement): HTMLElement | null {
  const controls = container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
  for (let i = controls.length - 1; i >= 0; i--) {
    if (isFocusableElementEnabled(controls[i]) && !controls[i].closest('[inert]')) return controls[i]
  }
  return null
}

function focusElement(element: HTMLElement | null): void {
  try {
    element?.focus({ preventScroll: true })
  } catch {
    element?.focus()
  }
}

function focusModalEntry(container: HTMLElement): void {
  const target = chooseInitialModalElement(getFocusableElements(container), container)
  focusElement(target)
}

function restoreModalFocus(target: HTMLElement | null, fallback: HTMLElement | null): void {
  focusElement(chooseRestoreFocusTarget(target, fallback))
}

type ModalKeyboardEvent = {
  key: string
  shiftKey: boolean
  preventDefault: () => void
  stopPropagation: () => void
}

function handleModalKeyboardEvent(
  event: ModalKeyboardEvent,
  dialog: HTMLElement | null,
  onEscape: () => void,
): void {
  if (isModalEscapeKey(event.key)) {
    event.preventDefault()
    event.stopPropagation()
    onEscape()
    return
  }
  if (event.key !== 'Tab' || !dialog || typeof document === 'undefined') return

  const target = resolveModalTabTarget(
    getFocusableElements(dialog),
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
    event.shiftKey,
  )
  if (!target) return
  event.preventDefault()
  event.stopPropagation()
  focusElement(target)
}

export function useModalFocusTrap<T extends HTMLElement>(
  dialogRef: RefObject<T>,
  options: {
    enabled?: boolean
    onEscape: () => void
  },
): (event: ReactKeyboardEvent<T>) => void {
  const { enabled = true, onEscape } = options
  const escapeRef = useLatestRef(onEscape)

  useLayoutEffect(() => {
    if (!enabled || typeof document === 'undefined') return undefined
    const previousFocus = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null

    let focusOutTimer = 0
    const focusEntry = () => {
      const dialog = dialogRef.current
      if (dialog && !dialog.contains(document.activeElement)) focusModalEntry(dialog)
    }
    // Enter before paint. A delayed entry can take focus from a control
    // the user already reached, especially when loading turns into Retry.
    focusEntry()

    const onFocusIn = (event: FocusEvent) => {
      const dialog = dialogRef.current
      const target = event.target
      if (!dialog || !(target instanceof Node) || dialog.contains(target)) return
      focusEntry()
    }
    const scheduleFocusReturn = () => {
      if (focusOutTimer) window.clearTimeout(focusOutTimer)
      focusOutTimer = window.setTimeout(focusEntry, 0)
    }
    const onDocumentKeyDown = (event: KeyboardEvent) => {
      handleModalKeyboardEvent(event, dialogRef.current, escapeRef.current)
    }
    document.addEventListener('focusin', onFocusIn)
    document.addEventListener('focusout', scheduleFocusReturn, true)
    document.addEventListener('keydown', onDocumentKeyDown, true)

    return () => {
      if (focusOutTimer) window.clearTimeout(focusOutTimer)
      document.removeEventListener('focusin', onFocusIn)
      document.removeEventListener('focusout', scheduleFocusReturn, true)
      document.removeEventListener('keydown', onDocumentKeyDown, true)
      const fallback = document.body instanceof HTMLElement ? document.body : null
      restoreModalFocus(previousFocus, fallback)
    }
  }, [dialogRef, enabled, escapeRef])

  return useCallback((event: ReactKeyboardEvent<T>) => {
    if (!enabled) return
    handleModalKeyboardEvent(event, dialogRef.current, escapeRef.current)
  }, [dialogRef, enabled, escapeRef])
}
