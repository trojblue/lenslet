import type { ButtonHTMLAttributes, MouseEventHandler } from 'react'

type Props = Pick<ButtonHTMLAttributes<HTMLButtonElement>,
  'aria-label' | 'aria-pressed' | 'children' | 'className' | 'disabled' | 'title'> & {
  quiet?: boolean
  onClick: MouseEventHandler<HTMLButtonElement>
}

/** Resolving an edit can put a new decision or a star under the same pointer or held key. */
export function ReviewAction({ onClick, quiet, className, ...props }: Props) {
  return (
    <button
      {...props}
      type="button"
      className={className ?? (quiet ? 'btn btn-sm btn-ghost' : 'btn btn-sm')}
      onKeyDown={(event) => {
        if (event.repeat && event.key === 'Enter') event.preventDefault()
      }}
      onMouseDown={(event) => {
        if (event.detail > 1) event.preventDefault()
      }}
      onClick={(event) => {
        if (event.detail <= 1) onClick(event)
      }}
    />
  )
}
