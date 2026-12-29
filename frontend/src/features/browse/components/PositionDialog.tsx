import { useLayoutEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { useModalDialog } from '../../../shared/hooks/useModalDialog'
import { useDelayedVisibility } from '../../../shared/hooks/useDelayedVisibility'

type PositionDialogProps = {
  index: number
  count: number
  onGo: (index: number) => void
  onClose: () => void
  keepOpen?: boolean
  pending?: boolean
  error?: string
  limited?: { first: number; last: number }
}

// Accept typed digits or a count copied from the gallery. Do not turn
// partial numbers, decimal fractions or malformed grouping into a jump.
export function parsePosition(input: string, count: number, locale?: string) {
  const text = input.trim()
  let plain = text
  if (!/^\d+$/.test(text)) {
    const digits = Array.from((9876543210).toLocaleString(locale, { useGrouping: false })).reverse()
    plain = Array.from(text, c => digits.includes(c) ? String(digits.indexOf(c)) : c).join('')
    if (!/^\d+$/.test(plain)) {
      const grouped = Number(plain.replace(/\D/g, ''))
      if (text !== grouped.toLocaleString(locale)) return null
      return grouped >= 1 && grouped <= count ? grouped : null
    }
  }
  const value = Number(plain)
  return value >= 1 && value <= count ? value : null
}

export default function PositionDialog({
  index, count, onGo, onClose, keepOpen, pending = false, error, limited,
}: PositionDialogProps) {
  const dialog = useModalDialog(true)
  const input = useRef<HTMLInputElement>(null)
  const [invalid, setInvalid] = useState(false)
  const [edited, setEdited] = useState(false)
  const total = count.toLocaleString()
  const loading = useDelayedVisibility(pending, 200)
  const hint = limited && `Order changed. Use positions ${limited.first.toLocaleString()} to ${limited.last.toLocaleString()} or return to the grid for the new order.`
  const message = invalid ? hint ?? `Enter a whole number from 1 to ${total}.` : !edited && error
  useLayoutEffect(() => { input.current?.select() }, [])

  return (
    <dialog ref={dialog} className="ui-dialog position-dialog" aria-labelledby="position-label"
      onClose={event => { if (!event.currentTarget.open) onClose() }}>
      <form onSubmit={event => {
        event.preventDefault()
        const field = input.current
        if (!field || !dialog.current?.open || pending) return
        setEdited(false)
        const number = parsePosition(field.value, count)
        if (number == null || (limited && (number < limited.first || number > limited.last))) {
          setInvalid(true)
          field.focus()
          field.select()
          return
        }
        // Return focus to the grid invoker before the jump takes ownership.
        // The viewer can leave the input open to cancel or retry a cold page.
        if (keepOpen) {
          field.focus()
          field.select()
        } else dialog.current.close()
        onGo(number - 1)
      }}>
        <header>
          <label id="position-label" htmlFor="gallery-position">Go to position</label>
          <span role="status">{loading && 'Loading…'}</span>
          <button className="btn btn-icon btn-ghost" type="button" aria-label="Close" onClick={onClose}>
            <X size={16} aria-hidden />
          </button>
        </header>
        <div>
          <input ref={input} id="gallery-position" className="input select-text" inputMode="numeric"
            defaultValue={index + 1} readOnly={pending} data-initial-focus autoComplete="off" enterKeyHint="go"
            aria-invalid={invalid || undefined} aria-describedby={message || hint ? 'position-message' : 'position-total'}
            onChange={() => { setInvalid(false); setEdited(true) }} />
          <span id="position-total">of {total}</span>
          <button type="submit" className="btn btn-primary" aria-disabled={pending || undefined}>Go</button>
        </div>
        {(message || hint) && <p id="position-message" role={message ? 'alert' : 'status'}>{message || hint}</p>}
      </form>
    </dialog>
  )
}
