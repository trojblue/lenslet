import { useMemo, useRef, type ReactNode, type RefObject } from 'react'
import { getImageLabel } from '../../../lib/paths'
import { CompactLabel, compactLabelParts } from '../../../shared/ui/CompactLabel'
import type { FacetDemandKind, FacetListDemand, MetricsFacetDemandAction } from '../model/facetDemand'
import { usePrepaintEffect } from '../model/facetPresentation'

export type FacetRetry = { run: () => void; retained?: boolean; retrying?: boolean }

export function useFacetTitles(showAll: boolean, options: readonly { label: string }[]) {
  const parts = useMemo(() => showAll ? compactLabelParts(options.map(option => option.label)) : null,
    [showAll, options])
  return (label: string) => parts && (
    <div className="ui-section-title mb-2" title={label}>
      <CompactLabel text={label} parts={parts.get(label)} />
    </div>
  )
}

export function FacetRetryButton({
  retry, target, label,
}: { retry: FacetRetry; target: RefObject<HTMLElement>; label: string }) {
  const busy = retry.retained || retry.retrying
  return (
    <button
      type="button"
      className="btn btn-xs btn-ghost min-w-[4.75em]"
      aria-label={retry.retrying ? undefined : label}
      aria-busy={busy || undefined}
      aria-disabled={busy || undefined}
      tabIndex={busy ? -1 : undefined}
      onClick={() => {
        if (busy) return
        // The button disappears on success. Keep keyboard focus in this group.
        target.current?.focus({ preventScroll: true })
        retry.run()
      }}
    >
      {retry.retrying ? 'Retrying' : 'Retry'}
    </button>
  )
}

export function FacetViewToggle({
  kind, fields, selected, demand: { showAll, schemaRevision }, listId, onDemandAction,
}: {
  kind: FacetDemandKind
  fields: readonly string[]
  selected: string
  demand: FacetListDemand
  listId: string
  onDemandAction: (action: MetricsFacetDemandAction) => void
}) {
  const opening = useRef<HTMLButtonElement | null>(null)
  usePrepaintEffect(() => {
    const toggle = opening.current
    opening.current = null
    if (!toggle || !showAll) return
    const panel = toggle.closest<HTMLElement>('[data-metrics-panel]')
    const list = document.getElementById(listId)
    if (!panel || !list) return
    // Reveal newly expanded fields without scrolling the toggle out of reach.
    const bounds = panel.getBoundingClientRect()
    const room = toggle.getBoundingClientRect().top - bounds.top - 4
    const overflow = list.getBoundingClientRect().bottom - bounds.bottom + 4
    if (room > 0 && overflow > 0) panel.scrollTop += Math.min(room, overflow)
  }, [listId, showAll])
  if (fields.length < 2) return null
  const metric = kind === 'metric'
  const label = showAll
    ? `Show one ${metric ? 'metric' : 'category'}`
    : `Show all ${metric ? 'metrics' : 'categories'}`
  return (
    <button
      type="button"
      className="btn btn-sm btn-ghost text-[11px]"
      onClick={(event) => {
        if (!showAll) opening.current = event.currentTarget
        onDemandAction({ type: 'set-show-all', kind, showAll: !showAll, fields, selected, schemaRevision })
      }}
      aria-label={label}
      aria-expanded={showAll}
      aria-controls={listId}
      data-scroll-toggle={listId}
      data-metric-show-all={metric || undefined}
      data-categorical-show-all={!metric || undefined}
    >
      {showAll ? 'Show one' : 'Show all'}
    </button>
  )
}

export default function FacetHeading({
  title,
  folder,
  retry,
  children,
}: { title: string; folder?: string; retry?: FacetRetry; children?: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null)
  return (
    <div className="facet-heading flex items-center gap-1">
      <h2 className="ui-section-title mr-auto flex items-baseline min-w-0 gap-1" ref={heading} tabIndex={-1}>
        <span className="shrink-0 max-w-full truncate" title={title}>{title}</span>
        {folder && <span className="truncate font-normal text-muted text-xs" title={folder}>in {getImageLabel(folder)}</span>}
      </h2>
      {retry && <FacetRetryButton retry={retry} target={heading} label="Retry loading values" />}
      {children}
    </div>
  )
}
