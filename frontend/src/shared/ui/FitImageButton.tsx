import { useEffect, useId, useRef, useState } from 'react'
import { Scan } from 'lucide-react'
import { LongPressController } from '../../lib/touch'

const shortcuts = 'Z switches between fit and actual size. Zoom with + or −. Pan with Shift + arrows.'

type Props = {
  onFit: () => void
  label?: string
  title?: string
} & (
  | { percent: number | null; preview?: boolean; readout?: never; detail?: never }
  | { readout: string | null; detail?: string; percent?: never; preview?: never }
)

export default function FitImageButton({
  percent, readout, preview, detail, onFit, label = 'Fit image to window', title = label,
}: Props) {
  const id = useId()
  const [dismissed, setDismissed] = useState(false)
  const [held, setHeld] = useState(false)
  const suppressTap = useRef(false)
  const [press] = useState(() => new LongPressController({
    onLongPress: () => {
      suppressTap.current = true
      setHeld(true)
    },
    onCancel: (reason) => { suppressTap.current = reason === 'movement' || reason === 'multitouch' },
  }))
  useEffect(() => () => press.destroy(), [press])
  const value = percent == null ? readout : `${Math.round(percent)}%`
  const unavailable = value == null
  const description = preview ? '1:1 shows pixels from a still preview. Downloads use the original.' : detail
  const hint = description ? `${description} ${shortcuts}` : shortcuts
  return (
    <>
      <button
        type="button"
        className="btn btn-ghost media-fit-button"
        aria-disabled={unavailable}
        onPointerDown={(event) => {
          suppressTap.current = unavailable
          if (!unavailable) press.pointerDown(event)
        }}
        onPointerMove={(event) => press.pointerMove(event)}
        onPointerUp={(event) => { press.pointerUp(event.pointerId); setHeld(false) }}
        onPointerCancel={(event) => { press.pointerCancel(event.pointerId); setHeld(false) }}
        onClick={(event) => {
          // Consume the tap synthesized after a hold, leaving keyboard and mouse usable.
          const mouse = 'pointerType' in event.nativeEvent && event.nativeEvent.pointerType === 'mouse'
          if (!unavailable && (!suppressTap.current || !event.detail || mouse)) onFit()
          suppressTap.current = false
        }}
        onKeyDown={() => setDismissed(true)}
        onBlur={() => setDismissed(false)}
        title={unavailable ? undefined : `${title}. ${hint}`}
        id={id}
        aria-label={label}
        aria-labelledby={unavailable ? undefined : `${id} ${id}-value`}
        aria-describedby={unavailable ? undefined : `${id}-shortcuts`}
      >
        <Scan size={16} aria-hidden />
        <span id={`${id}-value`}>
          {preview && <span className="media-preview-label">Preview </span>}
          {value ?? '—'}
        </span>
      </button>
      <span className="media-fit-hint" role="tooltip" id={`${id}-shortcuts`}
        data-held={held || undefined} hidden={unavailable || (dismissed && !held)}>
        {description && <span className="block">{description} </span>}
        {held ? `Tap to ${title.toLowerCase()}. Pinch to zoom.` : shortcuts}
      </span>
    </>
  )
}
