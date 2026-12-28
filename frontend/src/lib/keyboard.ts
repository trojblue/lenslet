import type { StarRating } from './types'

export type KeyHandler = (e: KeyboardEvent) => void

export interface KeyBinding {
  key: string
  handler: KeyHandler
  /** If true, also match when Ctrl/Cmd is held */
  withMod?: boolean
  /** If true, don't trigger when inside text inputs */
  ignoreInputs?: boolean
}

// A scrollable review or tool can own focus without containing an input.
const KEYBOARD_REGION_SELECTOR = '[role="region"][tabindex], [role="complementary"]'

const KEYBOARD_CONTROL_SELECTOR = [
  KEYBOARD_REGION_SELECTOR,
  'button',
  'a[href]',
  'input',
  'select',
  'summary',
  'textarea',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="button"]',
  '[role="checkbox"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="option"]',
  '[role="radio"]',
  '[role="searchbox"]',
  '[role="separator"]',
  '[role="slider"]',
  '[role="spinbutton"]',
  '[role="switch"]',
  '[role="tab"]',
  '[role="textbox"]',
  '[role="tree"]',
  '[role="treeitem"]',
].join(',')

type KeyboardLikeEvent = Pick<KeyboardEvent, 'altKey' | 'ctrlKey' | 'key' | 'metaKey'>
type KeyboardTargetEvent = KeyboardLikeEvent & Pick<KeyboardEvent, 'target'>

/** Check if the event target is an editable text-style control. */
export function isInputElement(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false
  return target.closest(
    'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="searchbox"], [role="combobox"]',
  ) !== null
}

export function isImageSlider(target: EventTarget | null): boolean {
  return typeof HTMLInputElement !== 'undefined' && target instanceof HTMLInputElement
    && target.type === 'range' && target.hasAttribute('data-image-slider')
}

export function platformModifier(): 'Ctrl' | 'Cmd' {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? 'Cmd' : 'Ctrl'
}

export function hasPlatformMod(e: KeyboardEvent | MouseEvent): boolean {
  return platformModifier() === 'Cmd' ? e.metaKey : e.ctrlKey
}

export function hasShortcutModifier(e: KeyboardLikeEvent): boolean {
  return e.altKey || e.ctrlKey || e.metaKey
}

export function ratingShortcutValue(event: KeyboardLikeEvent): StarRating | undefined {
  if (hasShortcutModifier(event) || !/^[0-5]$/.test(event.key)) return undefined
  return event.key === '0' ? null : Number(event.key) as StarRating
}

export function isKeyboardControlTarget(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false
  return target.closest(KEYBOARD_CONTROL_SELECTOR) !== null
}

export function isKeyboardRegionTarget(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false
  return target.closest(KEYBOARD_REGION_SELECTOR) !== null
}

// Viewer navigation buttons retain focus between photos. Number keys still
// rate that photo, but a focused tool elsewhere owns its own keystrokes.
export function isRatingShortcutTarget(target: EventTarget | null): boolean {
  if (!isKeyboardControlTarget(target)) return true
  return target instanceof HTMLElement && !!target.closest('[data-image-navigation]')
}

export function getHorizontalNavigationDelta(e: Pick<KeyboardEvent, 'key'>): -1 | 1 | null {
  const normalized = e.key.toLowerCase()
  if (e.key === 'ArrowRight' || normalized === 'd') return 1
  if (e.key === 'ArrowLeft' || normalized === 'a') return -1
  return null
}

function isVisibleElement(element: HTMLElement): boolean {
  if (!element.isConnected) return false
  const rect = element.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return false
  const style = window.getComputedStyle(element)
  return style.display !== 'none' && style.visibility !== 'hidden'
}

export function getTopmostModalDialog(): HTMLElement | null {
  if (typeof document === 'undefined' || typeof window === 'undefined') return null
  const dialogs = Array.from(
    document.querySelectorAll<HTMLElement>('dialog[open], [role="dialog"][aria-modal="true"]'),
  ).filter(isVisibleElement)
  return dialogs[dialogs.length - 1] ?? null
}

// A popover can leave focus on its trigger. Suspend background shortcuts
// for the whole time it is open, including when it is rendered in a portal.
export function hasActiveShortcutPopup(): boolean {
  if (typeof document === 'undefined') return false
  if (getTopmostModalDialog()) return true
  return Array.from(document.querySelectorAll<HTMLElement>(
    '[role="menu"], [role="listbox"], [aria-haspopup="dialog"][aria-expanded="true"]',
  )).some(isVisibleElement)
}

export function isTopmostModalDialog(dialog: HTMLElement | null): boolean {
  if (!dialog || typeof document === 'undefined') return false
  const topmost = getTopmostModalDialog()
  return topmost === null ? document.contains(dialog) : topmost === dialog
}

export function shouldHandleDialogNavigationKey(
  e: KeyboardTargetEvent,
  dialog: HTMLElement | null,
): boolean {
  return getHorizontalNavigationDelta(e) !== null
    && !hasShortcutModifier(e)
    && !isKeyboardControlTarget(e.target)
    && isTopmostModalDialog(dialog)
}

export function shouldHandleViewerNavigationKey(e: KeyboardTargetEvent): boolean {
  if (getHorizontalNavigationDelta(e) === null || hasShortcutModifier(e)) return false
  // The zoom and divider sliders own their arrows. A and D still step photos.
  return !isInputElement(e.target) || (isImageSlider(e.target) && !e.key.startsWith('Arrow'))
}

export function onKey(
  key: string,
  handler: KeyHandler,
  options: { ignoreInputs?: boolean; withMod?: boolean } = {}
): () => void {
  const { ignoreInputs = true, withMod = false } = options
  
  const h = (e: KeyboardEvent) => {
    if (e.key !== key) return
    if (ignoreInputs && isInputElement(e.target)) return
    if (withMod && !hasPlatformMod(e)) return
    handler(e)
  }
  
  window.addEventListener('keydown', h)
  return () => window.removeEventListener('keydown', h)
}

export function onKeys(bindings: KeyBinding[]): () => void {
  const handlers: (() => void)[] = []
  
  for (const binding of bindings) {
    handlers.push(
      onKey(binding.key, binding.handler, {
        ignoreInputs: binding.ignoreInputs ?? true,
        withMod: binding.withMod ?? false,
      })
    )
  }
  
  return () => {
    for (const cleanup of handlers) {
      cleanup()
    }
  }
}

export const Keys = {
  Enter: 'Enter',
  Escape: 'Escape',
  Space: ' ',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
} as const
