import type { StarRating } from './types'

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

// A popover can leave focus on its trigger. Suspend background shortcuts
// for the whole time it is open, including when it is rendered in a portal.
export function hasActiveShortcutPopup(): boolean {
  if (typeof document === 'undefined') return false
  return Array.from(document.querySelectorAll<HTMLElement>(
    'dialog[open], [role="dialog"][aria-modal="true"], [role="menu"], [role="listbox"], ' +
    '[aria-haspopup="dialog"][aria-expanded="true"]',
  )).some(isVisibleElement)
}

export function shouldHandleViewerNavigationKey(e: KeyboardTargetEvent): boolean {
  if (getHorizontalNavigationDelta(e) === null || hasShortcutModifier(e)) return false
  // The zoom and divider sliders own their arrows. A and D still step photos.
  return !isInputElement(e.target) || (isImageSlider(e.target) && !e.key.startsWith('Arrow'))
}
