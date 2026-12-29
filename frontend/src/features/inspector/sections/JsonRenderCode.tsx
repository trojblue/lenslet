import React from 'react'
import { formatPathLabel, type JsonRenderNode, type JsonRenderObjectEntry, type MetadataPathSegment } from '../model/metadataCompare'
import { SelectableCopy } from './SelectableCopy'

const JSON_INDENT = 2

const literal = { color: 'var(--json-literal)' }
const fallback = { color: 'var(--json-fallback)' }
const jsonKeyStyle = { color: 'var(--json-key)' }
const valueStyles = {
  string: { color: 'var(--json-string)' },
  number: { color: 'var(--json-number)' },
  null: literal,
  boolean: literal,
  undefined: fallback,
  fallback,
}

function renderEntry(
  { key, path, value }: JsonRenderObjectEntry,
  indent: number,
  onPathClick?: (path: MetadataPathSegment[]) => void,
) {
  const keyText = JSON.stringify(key)
  const label = <span style={jsonKeyStyle}>{keyText}</span>
  const content = <>{': '}{renderJsonNode(value, indent, onPathClick)}</>
  if (!onPathClick) return <>{label}{content}</>
  // A scalar and its key are one action. Containers leave nested actions
  // outside the key so each keeps its own keyboard target.
  const scalar = 'text' in value
  const pathLabel = formatPathLabel(path)
  return (
    <>
      <SelectableCopy
        className="ui-json-key select-text whitespace-pre-wrap"
        data-file-info-key={path.length === 1 && key === 'pil_info' || undefined}
        aria-label={`Copy value of ${keyText}${scalar ? `: ${value.text}` : ''}`}
        aria-description={path.length > 1 ? pathLabel : undefined}
        title={`Copy value of ${pathLabel}`}
        copy={() => onPathClick(path)}
      >
        {label}{scalar && content}
      </SelectableCopy>
      {!scalar && content}
    </>
  )
}

function renderJsonNode(
  node: JsonRenderNode,
  indent: number,
  onPathClick?: (path: MetadataPathSegment[]) => void,
): React.ReactNode {
  if ('text' in node) return <span style={valueStyles[node.kind]}>{node.text}</span>
  const array = node.kind === 'array'
  const entries = array ? node.items : node.entries
  if (!entries.length) return array ? '[]' : '{}'
  const next = indent + JSON_INDENT
  const padding = ' '.repeat(next)
  return (
    <>
      {array ? '[\n' : '{\n'}
      {entries.map((entry, index) => {
        const field = 'path' in entry
        return (
          <React.Fragment key={field ? JSON.stringify(entry.path) : index}>
            {padding}
            {field ? renderEntry(entry, next, onPathClick) : renderJsonNode(entry, next, onPathClick)}
            {index + 1 < entries.length ? ',' : ''}
            {'\n'}
          </React.Fragment>
        )
      })}
      {' '.repeat(indent)}
      {array ? ']' : '}'}
    </>
  )
}

interface JsonRenderCodeProps {
  node: JsonRenderNode
  onPathClick?: (path: MetadataPathSegment[]) => void
}

export function JsonRenderCode({ node, onPathClick }: JsonRenderCodeProps): JSX.Element {
  return <code className="block whitespace-pre-wrap">{renderJsonNode(node, 0, onPathClick)}</code>
}
