// Preserve the sign and least significant digits, including any exponent,
// when a long number must shrink. The owner exposes the full value.
export function NumberText({ label, value }: { label: string; value?: number }) {
  return (
    <span className="flex min-w-0" title={value === undefined ? undefined : String(value)} aria-hidden="true">
      {label.slice(0, 4)}
      {label.length > 4 && (
        <span className="truncate" dir="rtl"><bdi dir="ltr">{label.slice(4)}</bdi></span>
      )}
    </span>
  )
}
