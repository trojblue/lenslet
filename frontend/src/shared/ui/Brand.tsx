import { LENSLET_MARK } from '../../theme/runtime'

export default function Brand({ label = 'Lenslet' }: { label?: string }): JSX.Element {
  return (
    <span className="brand">
      <svg width="24" height="24" viewBox={LENSLET_MARK.viewBox} aria-hidden="true">
        <path d={LENSLET_MARK.frame} fill="var(--accent)" />
        <path d={LENSLET_MARK.lens} fill="var(--accent-hover)" />
      </svg>
      {label}
    </span>
  )
}
