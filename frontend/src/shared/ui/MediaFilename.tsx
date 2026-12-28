import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { useMediaControlRef } from '../hooks/useImageGestures'
import { FilenameText } from './FilenameText'

type Props = {
  path: string
  label: string
  side?: 'A' | 'B'
  className?: string
}

// A deep directory can otherwise leave every photo looking like the same
// "Trip/Unedited originals…_12.jpg". Shorten folders before the filename.
function ClippedFilename({ label, side }: Pick<Props, 'label' | 'side'>) {
  const split = Math.max(label.lastIndexOf('/'), label.lastIndexOf('\\'))
  // Compare adds folders only for identical basenames. Keep the part
  // that distinguishes A from B even when the header is narrow.
  if (side || split <= 0) return <FilenameText name={label} />
  return (
    <span className="media-path">
      <span className="filename-start">{label.slice(0, split)}</span>
      {label[split]}
      <span className="media-basename"><FilenameText name={label.slice(split + 1)} /></span>
    </span>
  )
}

// Keep short names as selectable text. Only a clipped name needs a control.
export default function MediaFilename({ path, label, side, className = '' }: Props) {
  const root = useRef<HTMLDivElement | null>(null)
  const filenameRef = useMediaControlRef(root)
  const disclosureRef = useMediaControlRef<HTMLButtonElement>()
  const id = useId()
  const text = useRef<HTMLSpanElement>(null)
  const [clipped, setClipped] = useState(false)
  const [expanded, setExpanded] = useState(false)
  useLayoutEffect(() => { setExpanded(false) }, [path])
  useLayoutEffect(() => {
    const node = text.current
    if (!node || expanded) return
    const measure = () => {
      // Include the room the disclosure itself occupies when testing fit.
      const button = node.nextElementSibling
      const free = button ? button.getBoundingClientRect().right - node.getBoundingClientRect().right : 0
      const parts = node.querySelectorAll('.filename-start, .filename-ending, .media-basename')
      let overflow = node.scrollWidth - node.clientWidth
      for (const part of parts) overflow += part.scrollWidth - part.clientWidth
      setClipped(overflow > free + 1)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [label, expanded, clipped])

  useEffect(() => {
    if (!expanded) return
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setExpanded(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      root.current?.querySelector('button')?.focus({ preventScroll: true })
      setExpanded(false)
    }
    // The stage captures drags and the modal owns Escape after this disclosure.
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('keydown', escape, true)
    return () => {
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('keydown', escape, true)
    }
  }, [expanded])

  return (
    <div
      ref={filenameRef}
      className={`media-filename ${className}`}
      data-side={side}
      data-expanded={expanded || undefined}
      tabIndex={expanded ? -1 : undefined}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setExpanded(false)
      }}
    >
      {side && <strong>{side}</strong>}
      <span id={id} ref={text} className={expanded ? undefined : 'truncate'} title={path}
        aria-live={side ? undefined : 'polite'}>
        {clipped && !expanded ? <ClippedFilename label={label} side={side} /> : label}
      </span>
      {clipped && (
        <button
          ref={disclosureRef}
          type="button"
          aria-label={`${expanded ? 'Collapse' : 'Show full'} filename${side ? ' ' + side : ''}`}
          aria-expanded={expanded}
          aria-controls={id}
          onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true })
            setExpanded(!expanded)
          }}
        >
          <ChevronDown className="disclosure-caret" size={14} aria-hidden />
        </button>
      )}
    </div>
  )
}
