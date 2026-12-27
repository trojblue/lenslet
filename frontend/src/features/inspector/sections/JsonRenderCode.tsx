import React from 'react'
import { formatPathLabel, type JsonRenderNode, type JsonRenderObjectEntry, type MetadataPathSegment } from '../model/metadataCompare'
import { SelectableCopy } from './SelectableCopy'

const JSON_INDENT = 2

const jsonStringStyle: React.CSSProperties = { color: 'var(--json-string)' }
const jsonNumberStyle: React.CSSProperties = { color: 'var(--json-number)' }
const jsonLiteralStyle: React.CSSProperties = { color: 'var(--json-literal)' }
const jsonFallbackStyle: React.CSSProperties = { color: 'var(--json-fallback)' }
const jsonKeyStyle: React.CSSProperties = { color: 'var(--json-key)' }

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
  switch (node.kind) {
    case 'null':
    case 'boolean':
      return <span style={jsonLiteralStyle}>{node.text}</span>
    case 'undefined':
    case 'fallback':
      return <span style={jsonFallbackStyle}>{node.text}</span>
    case 'string':
      return <span style={jsonStringStyle}>{node.text}</span>
    case 'number':
      return <span style={jsonNumberStyle}>{node.text}</span>
    case 'array':
      if (node.items.length === 0) return '[]'
      return (
        <>
          {'[\n'}
          {node.items.map((item, idx) => (
            <React.Fragment key={idx}>
              {' '.repeat(indent + JSON_INDENT)}
              {renderJsonNode(item, indent + JSON_INDENT, onPathClick)}
              {idx < node.items.length - 1 ? ',' : ''}
              {'\n'}
            </React.Fragment>
          ))}
          {' '.repeat(indent)}
          {']'}
        </>
      )
    case 'object':
      if (node.entries.length === 0) return '{}'
      return (
        <>
          {'{\n'}
          {node.entries.map((entry, idx) => (
            <React.Fragment key={JSON.stringify(entry.path)}>
              {' '.repeat(indent + JSON_INDENT)}
              {renderEntry(entry, indent + JSON_INDENT, onPathClick)}
              {idx < node.entries.length - 1 ? ',' : ''}
              {'\n'}
            </React.Fragment>
          ))}
          {' '.repeat(indent)}
          {'}'}
        </>
      )
  }
}

interface JsonRenderCodeProps {
  node: JsonRenderNode
  onPathClick?: (path: MetadataPathSegment[]) => void
}

export function JsonRenderCode({ node, onPathClick }: JsonRenderCodeProps): JSX.Element {
  return <code className="block whitespace-pre-wrap">{renderJsonNode(node, 0, onPathClick)}</code>
}
