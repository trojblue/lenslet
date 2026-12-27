import React from 'react'
import { ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react'
import type { CompareMetadataMatrixResult } from '../model/metadataCompare'
import { PathText } from './PathText'

const ROW_BATCH_SIZE = 120
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? React.useEffect : React.useLayoutEffect

function displayPathLabels(rows: CompareMetadataMatrixResult['rows']): string[] {
  // Only shorten the PNG transport prefix when the remainder identifies one
  // field. A nested "text" key or a second chunk may be meaningful.
  const labels = rows.map(({ key }) => key.replace(/^found_text_chunks\[\d+\]\.(?:text\.)?/, ''))
  const counts = new Map<string, number>()
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1)
  return labels.map((label, index) => counts.get(label) === 1 ? label : rows[index].key)
}

function useTableViewport(columns: CompareMetadataMatrixResult['columns'], open: boolean) {
  const viewport = React.useRef<HTMLDivElement>(null)
  const pan = React.useRef<{ x: number; left: number } | null>(null)
  const [edges, setEdges] = React.useState({ previous: false, next: false })

  const updateEdges = React.useCallback(() => {
    const el = viewport.current
    if (!el || !el.clientWidth) return
    const previous = el.scrollLeft > 1
    const next = el.scrollLeft < el.scrollWidth - el.clientWidth - 1
    setEdges((old) => old.previous === previous && old.next === next ? old : { previous, next })
  }, [])

  useIsomorphicLayoutEffect(() => {
    const el = viewport.current
    if (!open || !el) return
    const measure = () => {
      updateEdges()
      // WebKit needs an explicit tab stop to scroll a long filename.
      el.querySelectorAll<HTMLElement>('.metadata-column-label').forEach((label) => {
        if (label.scrollHeight > label.clientHeight) label.tabIndex = 0
        else label.removeAttribute('tabindex')
      })
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    const table = el.querySelector('table')
    if (table) observer.observe(table)
    return () => observer.disconnect()
  }, [columns, open, updateEdges])

  const move = (direction: -1 | 1) => {
    const el = viewport.current
    const column = el?.querySelector('thead th:nth-child(2)')
    if (!el || !column) return
    const width = column.getBoundingClientRect().width
    el.scrollLeft = (Math.round(el.scrollLeft / width) + direction) * width
    updateEdges()
  }

  const scrollable = edges.previous || edges.next
  const endPan = () => { pan.current = null }
  const handlers = {
    onScroll: updateEdges,
    onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => {
      if (!scrollable || event.pointerType !== 'mouse' || event.button !== 0) return
      if ((event.target as Element).closest('.metadata-column-nav')) return
      pan.current = { x: event.clientX, left: event.currentTarget.scrollLeft }
    },
    onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => {
      if (!pan.current || !event.buttons) return
      const el = event.currentTarget
      const delta = event.clientX - pan.current.x
      // Capture only a real drag. Ordinary clicks still reach copy buttons.
      if (!el.hasPointerCapture(event.pointerId)) {
        if (Math.abs(delta) < 4) return
        el.setPointerCapture(event.pointerId)
      }
      el.scrollLeft = pan.current.left - delta
    },
    onPointerUp: endPan,
    onPointerCancel: endPan,
    onPointerLeave: endPan,
    onFocus: (event: React.FocusEvent<HTMLDivElement>) => {
      if (pan.current || !event.target.matches('.inspector-scroll-value, .metadata-column-label')) return
      event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    },
  }
  return { viewport, edges, move, scrollable, handlers }
}

interface CompareMatrixTableProps {
  matrix: CompareMetadataMatrixResult
  open?: boolean
  onCopyCompareValue: (pathLabel: string, copyText: string) => void
}

export const CompareMatrixTable = React.memo(function CompareMatrixTable({
  matrix,
  open = true,
  onCopyCompareValue,
}: CompareMatrixTableProps): JSX.Element {
  const tableId = React.useId()
  const { viewport, edges, move, scrollable, handlers } = useTableViewport(matrix.columns, open)
  const [limit, setLimit] = React.useState(ROW_BATCH_SIZE)
  const scrollBeforeFileInfo = React.useRef<number | null>(null)
  const reveal = React.useRef<number | null>(null)

  // Enabling File info should immediately reveal its fields, even when
  // hundreds of alphabetically earlier differences would hide them.
  const rows = React.useMemo(() => {
    const fileInfo = matrix.rows.filter((row) => /^pil_info(?:\.|\[|$)/.test(row.key))
    if (!fileInfo.length) return matrix.rows
    const fields = new Set(fileInfo)
    return [...fileInfo, ...matrix.rows.filter((row) => !fields.has(row))]
  }, [matrix.rows])
  const showingFileInfo = rows !== matrix.rows
  const displayLabels = React.useMemo(() => displayPathLabels(rows), [rows])

  useIsomorphicLayoutEffect(() => {
    const el = viewport.current
    if (!el) return
    if (showingFileInfo) {
      scrollBeforeFileInfo.current = el.scrollTop
      el.scrollTop = 0
    } else if (scrollBeforeFileInfo.current !== null) {
      el.scrollTop = scrollBeforeFileInfo.current
      scrollBeforeFileInfo.current = null
    }
  }, [showingFileInfo, viewport])

  useIsomorphicLayoutEffect(() => {
    if (reveal.current === null) return
    const table = viewport.current?.querySelector('table')
    table?.tBodies[0]?.rows[reveal.current]?.querySelector('button')?.focus({ preventScroll: true })
    reveal.current = null
  }, [limit, viewport])

  return (
    <div
      ref={viewport}
      role="region"
      aria-label="Metadata differences"
      tabIndex={0}
      className="metadata-table-scroll scrollbar-thin overflow-auto max-h-80"
      data-scrollable={scrollable || undefined}
      {...handlers}
    >
      <table
        id={tableId}
        className="w-full table-fixed border-separate border-spacing-0 text-xs metadata-matrix"
        data-pair={matrix.columns.length === 2}
        style={{ '--image-count': matrix.columns.length } as React.CSSProperties}
      >
        <colgroup>
          <col />
          {matrix.columns.map((column) => <col key={column.path} />)}
        </colgroup>
        <thead className="sticky top-0 z-10">
          <tr>
            <th scope="col" aria-label="Path" className="sticky left-0 z-10 border-b border-r border-border/60 bg-surface text-left font-medium text-muted">
              <span className={scrollable ? 'sr-only' : 'px-2'}>Path</span>
              {scrollable && (
                <div className="metadata-column-nav">
                  {([-1, 1] as const).map((direction) => {
                    const previous = direction === -1
                    const label = previous ? 'Previous image column' : 'Next image column'
                    const Arrow = previous ? ChevronLeft : ChevronRight
                    const available = previous ? edges.previous : edges.next
                    return (
                      <button
                        key={direction}
                        className="btn btn-sm btn-icon btn-ghost"
                        type="button"
                        title={label}
                        aria-label={label}
                        aria-controls={tableId}
                        aria-disabled={!available || undefined}
                        onClick={available ? () => move(direction) : undefined}
                      >
                        <Arrow size={16} aria-hidden />
                      </button>
                    )
                  })}
                </div>
              )}
            </th>
            {matrix.columns.map((column, idx) => (
              <th
                key={column.path}
                scope="col"
                className="border-b border-border/60 bg-surface text-left font-normal text-muted"
                title={column.path}
              >
                <div className="metadata-column-label">#{idx + 1} <PathText text={column.label} kind="filename" /></div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, limit).map((row, rowIndex) => {
            const displayKey = displayLabels[rowIndex]
            return (
              <tr key={row.key}>
                <th
                  scope="row"
                  className="sticky left-0 z-[1] border-b border-r border-border/60 bg-panel text-left font-normal text-muted"
                  title={row.key}
                >
                  <button
                    type="button"
                    className="inspector-scroll-value"
                    onClick={() => onCopyCompareValue(displayKey, row.key)}
                    aria-label={`Copy path ${row.key}`}
                    title={`Copy path ${row.key}`}
                  >
                    <PathText text={displayKey} kind="field" />
                  </button>
                </th>
                {row.values.map((value, index) => {
                  const column = matrix.columns[index]
                  const id = `${tableId}-${rowIndex}-${index}`
                  const pathLabel = `${displayKey} from ${column.label}`
                  return (
                    <td key={column.path} className="border-b border-border/60">
                      {value === null ? (
                        <span className="metadata-missing" title="Missing value">
                          <span aria-hidden="true">—</span><span className="sr-only">Missing value</span>
                        </span>
                      ) : (
                        <button
                          type="button"
                          id={`${id}-copy`}
                          className="inspector-scroll-value"
                          onClick={() => onCopyCompareValue(pathLabel, value.copyText)}
                          aria-label={`Copy ${pathLabel}`}
                          aria-labelledby={`${id}-copy ${id}`}
                          title={`Copy ${pathLabel}`}
                        >
                          <span id={id}>{value.text}</span>
                        </button>
                      )}
                    </td>
                  )
                })}
              </tr>
            )
          })}
        </tbody>
      </table>
      {rows.length > limit && (
        <button
          type="button"
          className="inspector-subtoggle sticky left-0"
          aria-controls={tableId}
          onClick={() => {
            reveal.current = limit
            setLimit(limit + ROW_BATCH_SIZE)
          }}
        >
          <ChevronDown size={15} aria-hidden /> Show more
        </button>
      )}
    </div>
  )
})
