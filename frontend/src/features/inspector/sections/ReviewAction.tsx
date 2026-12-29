import { useRef, type ButtonHTMLAttributes, type MouseEventHandler } from 'react'

export type ReadDecision = () => readonly unknown[]

type Props = Pick<ButtonHTMLAttributes<HTMLButtonElement>,
  'aria-describedby' | 'aria-keyshortcuts' | 'aria-label' | 'aria-pressed' | 'children' | 'className' | 'disabled' | 'title'> & {
  quiet?: boolean
  readDecision: ReadDecision
  onClick: MouseEventHandler<HTMLButtonElement>
}

/** Resolving an edit can put a new decision or a star under the same pointer or held key. */
export function ReviewAction({ readDecision, onClick, quiet, className, ...props }: Props) {
  // A peer update can change the meaning of an otherwise identical button
  // between press and release. Keep the button mounted so focus stays put.
  const pressed = useRef<readonly unknown[] | null>(null)
  return (
    <button
      {...props}
      type="button"
      className={className ?? (quiet ? 'btn btn-sm btn-ghost' : 'btn btn-sm')}
      onPointerDown={event => {
        if (event.isPrimary && event.button === 0) pressed.current = readDecision()
      }}
      onPointerCancel={() => { pressed.current = null }}
      onKeyDown={(event) => {
        if (event.repeat && event.key === 'Enter') event.preventDefault()
        if (!event.repeat && (event.key === ' ' || event.key === 'Enter')) pressed.current = readDecision()
      }}
      onMouseDown={(event) => {
        if (event.detail > 1) event.preventDefault()
        // Touch-enabled Firefox can send only mouse events. A synthesized
        // mousedown after a tap must not replace the original press.
        else if (event.button === 0) pressed.current ??= readDecision()
      }}
      onClick={(event) => {
        const before = pressed.current
        pressed.current = null
        if (event.detail > 1) return
        if (before) {
          const now = readDecision()
          if (now.length !== before.length || before.some((value, i) => now[i] !== value)) return
        }
        onClick(event)
      }}
    />
  )
}
