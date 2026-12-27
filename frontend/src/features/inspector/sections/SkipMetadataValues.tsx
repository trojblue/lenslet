export function SkipMetadataValues({
  label = 'Skip metadata values',
  targetId,
}: { label?: string; targetId?: string }): JSX.Element {
  return (
    <button
      type="button"
      className="btn btn-sm metadata-skip"
      aria-controls={targetId}
      onClick={(event) => {
        if (targetId) {
          document.getElementById(targetId)?.focus()
          return
        }
        const nextSection = event.currentTarget.closest('.inspector-section')?.nextElementSibling
        nextSection?.querySelector<HTMLElement>('.inspector-section-title, .inspector-section-message')?.focus()
      }}
    >
      {label}
    </button>
  )
}
