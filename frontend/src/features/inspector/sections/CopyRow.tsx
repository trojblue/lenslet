import { useId } from 'react'
import { Check, ChevronDown } from 'lucide-react'
import { formatMetricValue } from '../../../lib/metricDisplay'
import { useInspectorMetadataDisclosure } from '../hooks/useInspectorMetadataDisclosure'
import { PathText } from './PathText'
import { SelectableCopy, selectedTextOnClick } from './SelectableCopy'

interface CopyRowProps {
  id: string
  label: string
  value: string | number
  copyText?: string
  copied: boolean
  onCopy: ((text: string) => void) | null
  source?: string
  kind?: 'quick' | 'path' | 'annotation' | 'score'
  highlighted?: boolean
  busy?: boolean
}

export function CopyRow({
  id, label, value: raw, copyText = String(raw), copied, onCopy, source, kind, highlighted, busy,
}: CopyRowProps): JSX.Element {
  const value = typeof raw === 'number' ? formatMetricValue(raw) : raw
  const valueId = useId()
  const actionId = `${valueId}-copy`
  const { ref, clipped, expanded, toggle } = useInspectorMetadataDisclosure(value, label)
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
  const Label = onCopy ? 'span' : 'dt'
  const Value = onCopy ? 'span' : 'dd'
  const content = (
    <>
      <Label className={`ui-kv-label ${quick ? 'quick-view-label' : 'inspector-value-clamp'}`} title={source} data-clamp>
        {quick && !expanded ? label : <bdi><PathText text={label} kind="field" /></bdi>}
      </Label>
      {' '}
      <Value
        id={valueId}
        data-clamp
        data-kind={kind}
        className={`ui-kv-value ${quick ? 'quick-view-value' : 'inspector-value-clamp'}`}
      >
        {value && kind === 'path' && expanded
          ? <bdi><PathText text={value} kind="path" /></bdi>
          : value || '—'}
      </Value>
      {onCopy && copied && <Check size={14} aria-hidden className="inspector-copied" />}
    </>
  )
  return (
    <div
      ref={ref}
      className="inspector-copy-row"
      data-inspector-row-id={id}
      data-highlighted={highlighted || undefined}
      aria-busy={busy || undefined}
      data-clipped={clipped || undefined}
      data-expanded={expanded || undefined}
    >
      {!onCopy ? (
        <dl className="ui-kv-row inspector-static-value" tabIndex={-1}>{content}</dl>
      ) : kind === 'annotation' ? (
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
          <ChevronDown className="disclosure-caret" size={16} aria-hidden />
        </button>
      )}
      {onCopy && <span className="sr-only" role="status">{copied ? `${label} copied` : ''}</span>}
    </div>
  )
}
