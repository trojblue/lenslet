import { APERTURE_BLADE, BLADE_ANGLES } from '../../theme/runtime'

export default function Brand({ label = 'Lenslet' }: { label?: string }): JSX.Element {
  return (
    <span className="brand">
      <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
        {BLADE_ANGLES.map((angle) => (
          <path key={angle} transform={`rotate(${angle} 12 12)`} d={APERTURE_BLADE} />
        ))}
      </svg>
      {label}
    </span>
  )
}
