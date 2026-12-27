type FileInfoToggleProps = {
  shown: boolean
  onToggle: () => void
  disabled?: boolean
}

export function FileInfoToggle({ shown, onToggle, disabled = false }: FileInfoToggleProps) {
  return (
    <button
      type="button"
      className="btn btn-sm btn-ghost"
      onClick={onToggle}
      disabled={disabled}
      aria-pressed={shown}
      aria-label={shown ? 'Hide file info' : 'Show file info'}
    >
      File info
    </button>
  )
}
