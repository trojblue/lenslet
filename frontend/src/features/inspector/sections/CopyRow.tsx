import { useId } from 'react'
import { Check, ChevronDown, ChevronUp } from 'lucide-react'
import { useInspectorMetadataDisclosure } from '../hooks/useInspectorMetadataDisclosure'
import { PathText } from './PathText'
import { SelectableCopy, selectedTextOnClick } from './SelectableCopy'

interface CopyRowProps {
  id: string
  label: string
  value: string
  copyText?: string
  copied: boolean
  onCopy: (text: string) => void
  source?: string
  kind?: 'quick' | 'path' | 'annotation' | 'score'
  highlighted?: boolean
}

export function CopyRow({
  id, label, value, copyText = value, copied, onCopy, source, kind, highlighted,
}: CopyRowProps): JSX.Element {
  const valueId = useId()
  const actionId = `${valueId}-copy`
  const { ref, clipped, expanded, toggle } = useInspectorMetadataDisclosure(value, label)
  const Chevron = expanded ? ChevronUp : ChevronDown
  const fullValue = copyText !== value && copyText.trim() ? copyText : undefined
  const quick = kind === 'quick'
  const action = {
    'aria-label': `Copy ${label}`,
    'aria-labelledby': `${actionId} ${valueId}`,
    'aria-description': fullValue,
    id: actionId,
    className: 'ui-kv-row inspector-copy-value',
    title: fullValue ?? value,
  }
  const content = (
    <>
      <span className={`ui-kv-label ${quick ? 'quick-view-label' : 'inspector-value-clamp'}`} title={source} data-clamp>
        {quick && !expanded ? label : <bdi><PathText text={label} kind="field" /></bdi>}
      </span>
      {' '}
      <span
        id={valueId}
        data-clamp
        data-kind={kind}
        className={`ui-kv-value ${quick ? 'quick-view-value' : 'inspector-value-clamp'}`}
      >
        {value && kind === 'path' && expanded
          ? <bdi><PathText text={value} kind="path" /></bdi>
          : value || '—'}
      </span>
      {copied && <Check size={14} aria-hidden className="inspector-copied" />}
    </>
  )
  return (
    <div
      ref={ref}
      className="inspector-copy-row"
      data-inspector-row-id={id}
      data-highlighted={highlighted || undefined}
      data-clipped={clipped || undefined}
      data-expanded={expanded || undefined}
    >
      {kind === 'annotation' ? (
        <SelectableCopy {...action} copy={() => onCopy(copyText)}>{content}</SelectableCopy>
      ) : (
        <button
          type="button"
          onClick={(event) => {
            if (expanded && selectedTextOnClick(event)) return
            onCopy(copyText)
          }}
          disabled={!copyText}
          {...action}
        >
          {content}
        </button>
      )}
      {clipped && (
        <button
          type="button"
          className="inspector-expand-value"
          aria-label={`${expanded ? 'Collapse' : 'Show full'} ${label}`}
          aria-expanded={expanded}
          aria-controls={valueId}
          title={expanded ? 'Collapse' : 'Show full value'}
          onClick={toggle}
        >
          <Chevron size={16} aria-hidden />
        </button>
      )}
      <span className="sr-only" role="status">{copied ? `${label} copied` : ''}</span>
    </div>
  )
}
