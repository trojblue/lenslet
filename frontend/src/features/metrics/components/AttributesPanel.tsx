import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Star } from 'lucide-react'
import type { FilterAST } from '../../../lib/types'
import {
  getDateRangeFilter,
  getHeightCompareFilter,
  getNameContainsFilter,
  getNameNotContainsFilter,
  getNotesContainsFilter,
  getNotesNotContainsFilter,
  getStarsInFilter,
  getStarsNotInFilter,
  getUrlContainsFilter,
  getUrlNotContainsFilter,
  getWidthCompareFilter,
  setDateRangeFilter,
  setHeightCompareFilter,
  setNameContainsFilter,
  setNameNotContainsFilter,
  setNotesContainsFilter,
  setNotesNotContainsFilter,
  toggleRating,
  setUrlContainsFilter,
  setUrlNotContainsFilter,
  setWidthCompareFilter,
} from '../../browse/model/filters'
import Dropdown from '../../../shared/ui/Dropdown'
import { useFilterDraft } from '../hooks/useFilterDraft'
import { usePrepaintEffect } from '../model/facetPresentation'

type CompareOp = '<' | '<=' | '>' | '>='
type Comparison = { op: CompareOp; value: number }

interface AttributesPanelProps {
  hidden?: boolean
  filters: FilterAST
  onChangeFilters: (filters: FilterAST) => void
}

const STAR_VALUES = [5, 4, 3, 2, 1, 0]
const COMPARE_OPS: CompareOp[] = ['<', '<=', '>', '>=']
const COMPARE_OPTIONS = COMPARE_OPS.map((op) => ({ value: op, label: op }))
const TEXT_COMMIT_DELAY_MS = 250

const TEXT_FILTERS = [
  {
    group: 'Filename',
    fields: [
      { label: 'Contains', placeholder: 'e.g. draft', read: getNameContainsFilter, write: setNameContainsFilter },
      { label: 'Does not contain', placeholder: 'e.g. v1', read: getNameNotContainsFilter, write: setNameNotContainsFilter },
    ],
  },
  {
    group: 'Notes',
    fields: [
      { label: 'Contain', placeholder: 'e.g. hero', read: getNotesContainsFilter, write: setNotesContainsFilter },
      { label: 'Do not contain', placeholder: 'e.g. todo', read: getNotesNotContainsFilter, write: setNotesNotContainsFilter },
    ],
  },
  {
    group: 'URL',
    fields: [
      { label: 'Contains', placeholder: 'e.g. s3://bucket', read: getUrlContainsFilter, write: setUrlContainsFilter },
      { label: 'Does not contain', placeholder: 'e.g. http://', read: getUrlNotContainsFilter, write: setUrlNotContainsFilter },
    ],
  },
]

export default function AttributesPanel({ hidden, filters, onChangeFilters }: AttributesPanelProps) {
  return (
    <div className="ui-card" data-attributes-card hidden={hidden}>
      <h2 className="ui-section-title mb-2">Attributes</h2>
      <div className="space-y-2">
        <div>
          <div className="ui-subsection-title mb-1">Rating</div>
          {(['include', 'exclude'] as const).map((mode) => {
            const group = mode === 'include' ? 'Include' : 'Exclude'
            const ratings = mode === 'include' ? getStarsInFilter(filters) : getStarsNotInFilter(filters)
            return (
              <fieldset className="mb-1" key={mode}>
                <legend className="ui-label">{group}</legend>
                <div className="rating-filter-options">
                  {STAR_VALUES.map((value) => {
                    const selected = ratings.includes(value)
                    const name = value === 0 ? 'unrated' : `${value} star${value === 1 ? '' : 's'}`
                    return (
                      <button
                        key={value}
                        type="button"
                        onClick={() => onChangeFilters(toggleRating(filters, mode, value))}
                        aria-pressed={selected}
                        aria-label={`${group} ${name}`}
                        title={`${group} ${name}`}
                      >
                        {value ? (
                          <>{value}<Star size={12} fill={selected ? 'currentColor' : 'none'} aria-hidden /></>
                        ) : 'Unrated'}
                      </button>
                    )
                  })}
                </div>
              </fieldset>
            )
          })}
        </div>

        {TEXT_FILTERS.map(({ group, fields }) => (
          <fieldset key={group}>
            <legend className="ui-subsection-title mb-1">{group}</legend>
            <div className="grid grid-cols-1 gap-1">
              {fields.map(({ label, placeholder, read, write }) => (
                <CommittedTextInput
                  key={label}
                  group={group}
                  label={label}
                  placeholder={placeholder}
                  value={read(filters) ?? ''}
                  onCommit={(value) => onChangeFilters(write(filters, value))}
                />
              ))}
            </div>
          </fieldset>
        ))}

        <DateFilter
          range={getDateRangeFilter(filters)}
          onChange={(range) => onChangeFilters(setDateRangeFilter(filters, range))}
        />
        <div>
          <div className="ui-subsection-title mb-1">Dimensions</div>
          <div className="grid grid-cols-1 gap-1">
            <DimensionFilter
              label="Width"
              compare={getWidthCompareFilter(filters)}
              onChange={(compare) => onChangeFilters(setWidthCompareFilter(filters, compare))}
            />
            <DimensionFilter
              label="Height"
              compare={getHeightCompareFilter(filters)}
              onChange={(compare) => onChangeFilters(setHeightCompareFilter(filters, compare))}
            />
          </div>
        </div>
      </div>
    </div>
  )
}

type DateRange = { from?: string; to?: string }
type DateDraft = { values: DateRange; incomplete?: keyof DateRange; showError?: boolean }

function incompleteDate(input: HTMLInputElement | null) {
  return !!input && (input.validity.badInput || input.value.length > 10)
}

function DateFilter({
  range,
  onChange,
}: {
  range: DateRange | null
  onChange: (range: DateRange) => void
}) {
  const [draft, setDraft] = useFilterDraft<DateDraft | null>(JSON.stringify(range), null)
  const fromRef = useRef<HTMLInputElement>(null)
  const toRef = useRef<HTMLInputElement>(null)
  const from = draft?.values.from ?? range?.from?.slice(0, 10) ?? ''
  const to = draft?.values.to ?? range?.to?.slice(0, 10) ?? ''
  const reversed = !draft?.incomplete && Boolean(from && to && from > to)
  const invalid = draft?.showError ? draft.incomplete : undefined
  const errorId = useId()
  const update = (bound: keyof DateRange, value: string, showError = false) => {
    const next = { ...draft?.values, [bound]: value }
    const start = next.from ?? from
    const end = next.to ?? to
    // Native dates expose both partial edits and deliberate clears as "".
    const incomplete = incompleteDate(fromRef.current) ? 'from' : incompleteDate(toRef.current) ? 'to' : null
    if (incomplete) {
      setDraft({ values: next, incomplete, showError }, !showError)
    } else if (start && end && start > end) {
      setDraft({ values: next })
    } else {
      setDraft(null)
      onChange({ ...range, ...next })
    }
  }
  usePrepaintEffect(() => {
    if (draft) return
    if (fromRef.current?.validity.badInput) fromRef.current.value = from
    if (toRef.current?.validity.badInput) toRef.current.value = to
  }, [draft, from, to])

  return (
    <div>
      <div className="mb-1 flex items-center justify-between gap-1">
        <div className="ui-subsection-title">Date added</div>
        {(reversed || invalid) && (
          <span className="text-xs text-danger" id={errorId} role="alert">
            {reversed ? 'End precedes start.' : 'Check the date.'}
          </span>
        )}
      </div>
      <div className="date-filters">
        {(['from', 'to'] as const).map((bound) => (
          <label key={bound}>
            <span className="ui-label">{bound === 'from' ? 'From' : 'To'}</span>
            <input
              id={`filter-${bound}`}
              ref={bound === 'from' ? fromRef : toRef}
              type="date"
              className="ui-input w-full"
              value={bound === 'from' ? from : to}
              min={bound === 'to' && from ? from : undefined}
              max={bound === 'from' && to ? to : undefined}
              aria-invalid={reversed || invalid === bound || undefined}
              aria-describedby={reversed || invalid === bound ? errorId : undefined}
              onInput={(event) => update(bound, event.currentTarget.value)}
              onBlur={({ currentTarget }) => {
                if (incompleteDate(currentTarget)) update(bound, currentTarget.value, true)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && incompleteDate(event.currentTarget)) {
                  event.preventDefault()
                  update(bound, event.currentTarget.value, true)
                } else if (event.key === 'Escape' && (draft || incompleteDate(event.currentTarget))) {
                  event.preventDefault()
                  event.currentTarget.value = range?.[bound]?.slice(0, 10) ?? ''
                  setDraft(null)
                }
              }}
            />
          </label>
        ))}
      </div>
    </div>
  )
}

interface CommittedTextInputProps {
  group: string
  label: string
  value: string
  placeholder: string
  onCommit: (value: string) => void
}

export function commitTextDraft(
  activeDraft: string | null,
  value: string,
  onCommit: (value: string) => void,
): null {
  if (activeDraft !== null && activeDraft !== value) onCommit(activeDraft)
  return null
}

export function parseDimensionDraft(raw: string): number | null | undefined {
  if (!raw.trim()) return null
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : undefined
}

function CommittedTextInput({
  group,
  label,
  value,
  placeholder,
  onCommit,
}: CommittedTextInputProps): JSX.Element {
  const inputId = useId()
  const [activeDraft, setActiveDraft] = useState<string | null>(null)
  const [composing, setComposing] = useState(false)
  const onCommitRef = useRef(onCommit)
  usePrepaintEffect(() => {
    onCommitRef.current = onCommit
  }, [onCommit])
  const displayedValue = activeDraft ?? value
  const name = `${group} ${label.toLowerCase()}`

  const commit = useCallback(() => {
    const nextDraft = commitTextDraft(activeDraft, value, onCommitRef.current)
    if (nextDraft !== activeDraft) setActiveDraft(nextDraft)
  }, [activeDraft, value])

  useEffect(() => {
    if (composing || activeDraft === null || activeDraft === value) return
    return scheduleCommittedText(commit, TEXT_COMMIT_DELAY_MS)
  }, [activeDraft, commit, composing, value])

  return (
    <div className="block">
      <label className="ui-label" htmlFor={inputId}>{label}</label>
      <div className="flex gap-1">
        <input
          id={inputId}
          className="ui-input min-w-0 flex-1"
          aria-label={name}
          value={displayedValue}
          placeholder={placeholder}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          onChange={(event) => setActiveDraft(event.currentTarget.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            // Commit before Tab chooses its target. Otherwise blur disables
            // the Apply button as it receives focus and strands focus on body.
            if (event.key === 'Enter' || event.key === 'Tab') {
              if (event.key === 'Enter') event.preventDefault()
              commit()
            } else if (event.key === 'Escape' && activeDraft !== null) {
              event.preventDefault()
              setActiveDraft(null)
            }
          }}
        />
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          disabled={composing || activeDraft === null || activeDraft === value}
          onPointerDown={(event) => {
            // Keep focus in the input until the click commits the draft.
            if (event.button === 0) event.preventDefault()
          }}
          onClick={commit}
          aria-label={`Apply ${name}`}
        >
          Apply
        </button>
      </div>
    </div>
  )
}

function DimensionFilter({
  label,
  compare,
  onChange,
}: {
  label: 'Width' | 'Height'
  compare: Comparison | null
  onChange: (compare: Comparison | null) => void
}) {
  const inputId = useId()
  const errorId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const filterIdentity = compare ? `${compare.op}:${compare.value}` : 'none'
  const [op, setOperator] = useFilterDraft<CompareOp>(filterIdentity, compare?.op ?? '>=')
  const [draft, setDraft] = useFilterDraft<{ value: string; invalid: boolean } | null>(filterIdentity, null)
  const invalid = draft?.invalid
  const committed = compare ? String(compare.value) : ''

  usePrepaintEffect(() => {
    const input = inputRef.current
    if (!draft && input?.validity.badInput) input.value = committed
  }, [committed, draft])

  const commit = (input: HTMLInputElement) => {
    const value = parseDimensionDraft(input.value)
    if (input.validity.badInput || value === undefined) {
      setDraft({ value: input.value, invalid: true })
      return
    }
    if (draft && draft.value !== committed) {
      setOperator(null)
      onChange(value === null ? null : { op, value })
    }
    setDraft(null)
  }

  return (
    <div>
      <div className="flex items-baseline justify-between gap-1">
        <label className="ui-label" htmlFor={inputId}>{label}</label>
        {invalid && <span className="text-xs text-danger" id={errorId} role="alert">Enter 0 or more.</span>}
      </div>
      <div className="flex gap-2">
        <div className="w-16 shrink-0" data-dimension-operator={label.toLowerCase()}>
          <Dropdown
            value={op}
            onChange={(next) => {
              const nextOp = next as CompareOp
              if (compare) onChange({ op: nextOp, value: compare.value })
              else setOperator(nextOp)
            }}
            options={COMPARE_OPTIONS}
            aria-label={`${label} operator`}
            title={`${label} ${op}`}
            triggerClassName="w-16 justify-between px-2"
            width="trigger"
          />
        </div>
        <input
          id={inputId}
          ref={inputRef}
          type="number"
          aria-label={`${label} pixels`}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? errorId : undefined}
          className="ui-input ui-number flex-1"
          min={0}
          step="any"
          value={draft?.value ?? committed}
          placeholder="px"
          onInput={(event) => setDraft({ value: event.currentTarget.value, invalid: false }, true)}
          onBlur={(event) => commit(event.currentTarget)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              commit(event.currentTarget)
            } else if (event.key === 'Escape' && draft) {
              event.preventDefault()
              setDraft(null)
            }
          }}
        />
      </div>
    </div>
  )
}

export function scheduleCommittedText(
  commit: () => void,
  delayMs = TEXT_COMMIT_DELAY_MS,
): () => void {
  const timer = globalThis.setTimeout(commit, Math.max(0, delayMs))
  return () => globalThis.clearTimeout(timer)
}
