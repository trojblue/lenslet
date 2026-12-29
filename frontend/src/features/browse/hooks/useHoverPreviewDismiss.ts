import { useLayoutEffect, useRef } from 'react'
import { hasShortcutModifier, isInputElement } from '../../../lib/keyboard'
import { gridCell } from '../model/gridFocus'

type PreviewOptions = {
  path: string | null
  visible: boolean
  failed: boolean
  selection: readonly string[]
  dismiss: () => void
}

function retryPath(trigger: DOMRect, retry: DOMRect) {
  const startX = trigger.left + trigger.width / 2
  const startY = trigger.top + trigger.height / 2
  const endX = retry.left + retry.width / 2
  const endY = retry.top + retry.height / 2
  // Allow a detour of one magnifier width on the way to Retry. This also
  // covers diagonal gaps and users who pause between the two controls.
  const limit = Math.hypot(endX - startX, endY - startY) + trigger.width
  return ({ clientX: x, clientY: y }: MouseEvent) =>
    Math.hypot(x - startX, y - startY) + Math.hypot(x - endX, y - endY) <= limit
}

export function useHoverPreviewDismiss({ path, visible, failed, selection, dismiss }: PreviewOptions) {
  const retryButton = useRef<HTMLButtonElement>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  const failedPath = useRef<string | null>(null)

  useLayoutEffect(() => {
    if (failed || !returnFocus.current) return
    if (document.activeElement === document.body) returnFocus.current.focus({ preventScroll: true })
    returnFocus.current = null
  }, [failed])

  useLayoutEffect(() => {
    if (!path) return
    // Preserve the request through pointerdown and focus so activation
    // can reuse the photo, even if the preview has already decoded.
    const cell = failed ? null : gridCell(path)
    const trigger = cell?.querySelector('.grid-item-preview-hotspot')
    const outside = ({ type, target }: Event) => {
      if (type === 'focusin' && target === returnFocus.current) return
      if (target instanceof Element && (trigger?.contains(target) || target.closest('.grid-hover-preview'))) return
      dismiss()
    }
    const keydown = (event: KeyboardEvent) => {
      const retry = retryButton.current
      const activate = event.key === 'Enter' || event.key === ' '
      if (activate && (event.target === retry || event.target === trigger)) return
      const shortcut = !event.isComposing && !hasShortcutModifier(event) && !isInputElement(event.target)
      // A pointer hover leaves keyboard focus on the underlying photo.
      if (shortcut && event.key === 'Enter' && event.target === cell && trigger?.matches(':hover')) return
      if (retry && shortcut && event.key === 'Tab' && !event.shiftKey
        && event.target !== retry && event.target instanceof HTMLElement) {
        event.preventDefault()
        returnFocus.current = event.target
        retry.focus({ preventScroll: true })
        return
      }
      // The Inspector still owns the selection underneath a pointer preview.
      // A rating must never reach a different image or a hidden batch.
      const sameImage = selection.length === 1 && selection[0] === path
      const unsafeRating = shortcut && /^[0-5]$/.test(event.key) && (failed || !sameImage)
      if (visible && !event.isComposing && (event.key === 'Escape' || unsafeRating)) {
        event.preventDefault()
        event.stopPropagation()
      }
      dismiss()
    }
    window.addEventListener('keydown', keydown, true)
    window.addEventListener('focusin', outside, true)
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('blur', dismiss)
    window.addEventListener('resize', dismiss)
    window.addEventListener('popstate', dismiss)
    return () => {
      window.removeEventListener('keydown', keydown, true)
      window.removeEventListener('focusin', outside, true)
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('blur', dismiss)
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('popstate', dismiss)
    }
  }, [dismiss, failed, path, selection, visible])

  useLayoutEffect(() => {
    // After a pointer retry, the decoded preview no longer takes events and
    // the cursor can be between cards. No card will receive a mouseleave.
    const recovered = visible && path === failedPath.current
    failedPath.current = failed ? path : null
    if (!path || (!failed && !recovered)) return
    const trigger = gridCell(path)?.querySelector('.grid-item-preview-hotspot')
    const retry = retryButton.current
    let crossing = trigger && retry
      ? retryPath(trigger.getBoundingClientRect(), retry.getBoundingClientRect())
      : null
    const move = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (target.closest('.grid-hover-preview')) {
        crossing = null
        return
      }
      if (trigger?.contains(target)) return
      if (!crossing?.(event)) {
        dismiss()
        return
      }
      // A dense grid can put another magnifier in the gap. Keep it from
      // starting a new preview during the crossing. Clicks still work.
      if (target.closest('.grid-item-preview-hotspot')) event.stopPropagation()
    }
    const exit = (event: MouseEvent) => {
      if (event.relatedTarget === null) dismiss()
    }
    window.addEventListener('mousemove', move, true)
    window.addEventListener('mouseout', exit)
    return () => {
      window.removeEventListener('mousemove', move, true)
      window.removeEventListener('mouseout', exit)
    }
  }, [dismiss, failed, path, visible])

  return retryButton
}
