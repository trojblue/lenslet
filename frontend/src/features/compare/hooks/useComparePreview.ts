import { useLayoutEffect, useState } from 'react'
import { hasShortcutModifier, isImageSlider, isInputElement } from '../../../lib/keyboard'

type HeldKey = { code: string; side: 'A' | 'B' }

/** A preview only changes the clip. Releasing B while still holding A
 * returns to A, then the untouched divider when both are released. */
export function useComparePreview(pair: string | null, heldAt: number | null, split: number) {
  const [keys, setKeys] = useState<HeldKey[]>([])
  const active = keys.length > 0
  useLayoutEffect(() => {
    if (!active) return
    const release = (event: KeyboardEvent) => {
      // A modifier pressed in the meantime can change event.key.
      setKeys(held => held.filter(key => key.code !== (event.code || event.key)))
    }
    const reset = () => setKeys([])
    window.addEventListener('keyup', release, true)
    window.addEventListener('blur', reset)
    document.addEventListener('focusin', reset)
    document.addEventListener('visibilitychange', reset)
    return () => {
      window.removeEventListener('keyup', release, true)
      window.removeEventListener('blur', reset)
      document.removeEventListener('focusin', reset)
      document.removeEventListener('visibilitychange', reset)
    }
  }, [active])
  useLayoutEffect(() => { setKeys(held => held.length ? [] : held) }, [pair])

  function handleKey(event: KeyboardEvent) {
    if (!pair || event.isComposing || hasShortcutModifier(event)) return false
    if (isInputElement(event.target) && !isImageSlider(event.target)) return false
    if (event.key !== '1' && event.key !== '2') {
      if (active && isImageSlider(event.target)) setKeys([])
      return false
    }
    event.preventDefault()
    const code = event.code || event.key
    const side = event.key === '1' ? 'A' : 'B'
    if (!event.repeat) setKeys(previous => [{ code, side }, ...previous.filter(key => key.code !== code)])
    return true
  }

  const pressed = heldAt == null ? undefined : heldAt * 100 < split ? 'A' : 'B'
  return { side: pair ? keys[0]?.side ?? pressed : undefined, handleKey }
}
