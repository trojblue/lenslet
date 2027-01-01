import { Check, Images } from 'lucide-react'
import { useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { CompactLabel, compactLabelParts } from '../../../shared/ui/CompactLabel'
import { usePrepaintEffect, type FacetFieldState, type FacetSelectionSize } from '../model/facetPresentation'
import { fieldKeyboardTarget } from '../model/fieldNavigation'
import { FacetSummary } from './FacetSummary'
import type { FacetScope } from '../model/metricValues'

type Counts = {
  populationCount: number
  filteredCount: number
  selectedCount: number
}

type OptionId = string | number
export type FacetPositions = Map<string, { focused: OptionId | null; top?: number | 'end' }>

interface FacetOptionsProps<T extends Counts> {
  fieldName: string
  fieldKey?: string
  positions?: FacetPositions
  selectionSize?: FacetSelectionSize
  options: T[]
  label: (option: T) => string
  identifier: (option: T) => OptionId
  selected: (option: T) => boolean
  toggle: (option: T) => void
  clear: () => void
  active: boolean
  scope?: FacetScope
  state: FacetFieldState
  subject: 'field' | 'metric'
}

export function FacetOptions<T extends Counts>({
  fieldName, fieldKey = fieldName, positions, options, label, identifier, selected, toggle, clear,
  active, scope, selectionSize, state, subject,
}: FacetOptionsProps<T>): JSX.Element {
  const [lastFocus, setLastFocus] = useState<{ fieldKey: string; id: OptionId } | null>(null)
  const focused = lastFocus?.fieldKey === fieldKey ? lastFocus.id : positions?.get(fieldKey)?.focused ?? null
  const bodyRef = useRef<HTMLDivElement>(null)
  const controlRef = useRef<HTMLButtonElement>(null)
  const previous = options.findIndex((option) => identifier(option) === focused)
  const tabStop = previous >= 0 ? previous : Math.max(0, options.findIndex(selected))
  const total = (key: keyof Counts) => options.reduce((sum, option) => sum + option[key], 0)
  const ready = state === 'ready'
  const parts = useMemo(() => compactLabelParts(options.map(label)), [options, label])
  const selectionCount = total('selectedCount')
  // The selected photo's row may be outside the scrolled list. Show its
  // value in the same reserved line used for a single numeric selection.
  const single = (selectionSize ?? selectionCount) === 1
    ? options.find(option => option.selectedCount === 1) : null
  const singleLabel = single && label(single)

  // Returning from another tool or a virtual scroll remounts the options.
  // Keep the last row visible when Show all changes the list height.
  usePrepaintEffect(() => {
    const list = bodyRef.current
    if (!list || !ready) return
    const position = positions?.get(fieldKey)
    if (position?.top !== undefined) {
      list.scrollTop = position.top === 'end' ? list.scrollHeight : position.top
    } else {
      const selected = controlRef.current
      list.scrollTop = selected?.ariaPressed === 'true'
        ? list.scrollTop + selected.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom
        : 0
    }
  }, [fieldKey, positions, ready])

  const navigate = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const button = event.currentTarget
    const list = button.parentElement
    if (!list) return
    const pageSize = Math.floor(list.clientHeight / button.offsetHeight)
    const next = fieldKeyboardTarget(event.key, index, options.length, pageSize)
    if (next == null) return
    event.preventDefault()
    if (next === index) return
    const target = list.children[next]
    if (!(target instanceof HTMLButtonElement)) return
    target.focus({ preventScroll: true })
    target.scrollIntoView({ block: 'nearest' })
  }

  return (
    <>
      <FacetSummary
        fieldName={fieldName}
        controlRef={controlRef}
        state={state}
        population={total('populationCount')}
        scope={scope}
        filtered={total('filteredCount')}
        selectionSize={selectionSize}
        selected={selectionCount}
        selectionValue={singleLabel ? { text: singleLabel, parts: parts.get(singleLabel) } : null}
        values={options.length}
        classes={subject === 'metric'}
        active={active}
        onClear={clear}
      />
      <div
        ref={bodyRef}
        className="facet-body scrollbar-thin"
        data-facet-body
        role={ready ? 'toolbar' : undefined}
        aria-label={ready ? `${fieldName} filters` : undefined}
        aria-orientation={ready ? 'vertical' : undefined}
        onScroll={({ currentTarget: list }) => {
          if (!ready || !list.clientHeight || list.scrollHeight <= list.clientHeight) return
          const end = list.scrollTop > 0 && list.scrollTop + list.clientHeight >= list.scrollHeight - 1
          positions?.set(fieldKey, { focused, top: end ? 'end' : list.scrollTop })
        }}
      >
        {ready ? options.map((option, index) => {
          const name = label(option)
          const id = identifier(option)
          const { selectedCount, populationCount, filteredCount } = option
          const showFiltered = typeof scope?.filtered !== 'string' && filteredCount !== populationCount
          const population = populationCount.toLocaleString()
          return (
            <button
              key={id}
              ref={index === tabStop ? controlRef : undefined}
              tabIndex={index === tabStop ? 0 : -1}
              type="button"
              className="facet-option"
              title={name}
              aria-pressed={selected(option)}
              onFocus={() => {
                setLastFocus({ fieldKey, id })
                // A list that fits has no scroll position to restore. When
                // Show one shrinks it, reveal the newly selected row.
                const list = bodyRef.current
                const top = list && list.scrollHeight > list.clientHeight ? positions?.get(fieldKey)?.top : undefined
                positions?.set(fieldKey, { focused: id, top })
              }}
              onKeyDown={(event) => navigate(event, index)}
              onClick={() => toggle(option)}
            >
              <Check size={14} aria-hidden />
              <span className="truncate" dir={/[\\/]/.test(name) && !parts.has(name) ? 'rtl' : 'auto'}>
                <bdi><CompactLabel text={name} parts={parts.get(name)} /></bdi>
              </span>
              <span
                className="facet-selection"
                data-count-role="row-selected"
                title={selectedCount ? `${selectedCount} selected` : undefined}
              >
                {selectedCount > 0 && (
                  <>
                    <Images size={12} aria-hidden />
                    {selectedCount.toLocaleString()}<span className="sr-only"> selected</span>
                  </>
                )}
              </span>
              <span data-count-role="row-filtered-population">
                {showFiltered ? <>{filteredCount.toLocaleString()}<span> of {population}</span></> : population}
              </span>
            </button>
          )
        }) : (
          <div className="facet-status" role="status">
            {state === 'pending' ? `Loading values for this ${subject}…`
              : state === 'error' ? `Could not load values for this ${subject}.`
                : `No values found for this ${subject}.`}
          </div>
        )}
      </div>
    </>
  )
}
