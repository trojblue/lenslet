import { useId } from 'react'
import { Check, ChevronDown, ChevronUp } from 'lucide-react'
import { filenameParts } from '../../../shared/ui/FilenameText'
import { useInspectorMetadataDisclosure } from '../hooks/useInspectorMetadataDisclosure'
import { PathText } from './PathText'
import { SelectableCopy } from './SelectableCopy'

interface InspectorFilenameProps {
  filename: string
  path: string | null
  copied: boolean
  onCopy: (path: string) => void
}

export function InspectorFilename({ filename, path, copied, onCopy }: InspectorFilenameProps): JSX.Element {
  const id = useId()
  const { ref, clipped, expanded, toggle } = useInspectorMetadataDisclosure(filename)
  const Chevron = expanded ? ChevronUp : ChevronDown
  const { start, ending, extension } = filenameParts(filename, true)
  return (
    <div className="inspector-filename-row" ref={ref} data-clipped={clipped || undefined} data-expanded={expanded || undefined}>
      <h2 id={id} title={path ?? filename} aria-label={filename}>
        <SelectableCopy
          className="inspector-filename-copy select-text"
          aria-label={`Copy image path ${path ?? filename}`}
          copy={() => { if (path) onCopy(path) }}
        >
          <span className="inspector-value-clamp inspector-filename" data-clamp>
            {start && ending ? (
              <>
                <span>
                  <PathText text={start} kind="filename" />
                  {/[\\/]$/.test(start) && <wbr />}
                </span>
                <span><PathText text={ending + extension} kind="filename" /></span>
              </>
            ) : <PathText text={filename} kind="filename" />}
          </span>
        </SelectableCopy>
      </h2>
      {copied && <Check size={14} aria-hidden className="inspector-copied" />}
      <span className="sr-only" role="status">{copied ? 'Image path copied' : ''}</span>
      {clipped && (
        <button
          type="button"
          className="inspector-filename-toggle"
          aria-label={expanded ? 'Collapse filename' : 'Show full filename'}
          aria-controls={id}
          aria-expanded={expanded}
          onClick={toggle}
          title={path ?? filename}
        >
          <Chevron size={16} aria-hidden />
        </button>
      )}
    </div>
  )
}
