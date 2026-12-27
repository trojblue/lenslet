import React, { useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { useMediaQuery } from '../../../shared/hooks/useMediaQuery'
import { fieldKeyboardTarget, revealFocusedField } from '../model/fieldNavigation'
import { alignedFacetBatchKeys, facetSchemaKey } from '../model/facetDemand'
import { usePrepaintEffect } from '../model/facetPresentation'

export {
  alignedFacetBatchKeys,
  initialFacetBatchKeys,
  resolveVisibleFacetBatch,
} from '../model/facetDemand'

interface VirtualFieldListProps {
  keys: readonly string[]
  kind: 'metric' | 'categorical'
  schemaRevision: number
  active?: boolean
  onVisibleKeysChange?: (keys: string[]) => void
  renderCard: (key: string) => React.ReactNode
}

const CARD_GAP = 12

// Keep the field and fractional offset, since hiding the list can reset
// scrollTop and resizing can clamp it before ResizeObserver runs.
function useFieldViewport(scrollRef: React.RefObject<HTMLDivElement>, active: boolean, cardLimit: number) {
  const [viewport, setViewport] = useState(cardLimit)
  const height = Math.min(viewport, cardLimit)
  const position = useRef<number | 'end'>(0)
  const currentHeight = React.useCallback(() => {
    const next = scrollRef.current?.clientHeight
    if (!next || next === viewport) return height
    flushSync(() => setViewport(next))
    return Math.min(next, cardLimit)
  }, [cardLimit, height, scrollRef, viewport])
  usePrepaintEffect(() => {
    const list = scrollRef.current
    if (!list || !active) return
    if (list.clientHeight && list.clientHeight !== viewport) {
      setViewport(list.clientHeight)
      return
    }
    list.scrollTop = position.current === 'end'
      ? list.scrollHeight
      : position.current * (height + CARD_GAP)
    if (list.contains(document.activeElement)) revealFocusedField(document.activeElement)
    const observer = new ResizeObserver(currentHeight)
    observer.observe(list)
    return () => observer.disconnect()
  }, [active, currentHeight, height, scrollRef, viewport])
  return { height, viewport, position, currentHeight }
}

export default function VirtualFieldList({
  keys,
  kind,
  schemaRevision,
  active = true,
  onVisibleKeysChange,
  renderCard,
}: VirtualFieldListProps): JSX.Element {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  // Match the single-field plot and fit whole option rows in either input mode.
  const cardLimit = useMediaQuery('(pointer: coarse)') ? 262 : 244
  const { height: estimateSize, viewport, position, currentHeight } = useFieldViewport(scrollRef, active, cardLimit)
  const schemaKey = facetSchemaKey(keys)
  const [ownedRange, setOwnedRange] = useState(() => ({
    schemaKey,
    schemaRevision,
    indices: virtualFieldViewportIndices(0, estimateSize, keys.length, estimateSize),
  }))
  const rangeCompatible = ownedRange.schemaKey === schemaKey
    && ownedRange.schemaRevision === schemaRevision
  const visibleIndices = useMemo(() => resolveVirtualFieldIndices(
    ownedRange.schemaKey,
    ownedRange.schemaRevision,
    ownedRange.indices,
    schemaKey,
    schemaRevision,
    keys.length,
    estimateSize,
  ), [
    estimateSize,
    keys.length,
    ownedRange.indices,
    ownedRange.schemaKey,
    ownedRange.schemaRevision,
    schemaKey,
    schemaRevision,
  ])
  usePrepaintEffect(() => {
    if (!rangeCompatible && scrollRef.current) {
      position.current = 0
      scrollRef.current.scrollTop = 0
    }
  })
  const stride = estimateSize + CARD_GAP
  const totalSize = keys.length ? keys.length * stride - CARD_GAP : 0
  const renderedKeys = active ? visibleIndices.map((index) => keys[index]) : []

  const publishVisibleIndices = (indices: readonly number[]) => {
    flushSync(() => {
      const nextKeys = alignedFacetBatchKeys(keys, indices)
      if (nextKeys.length) onVisibleKeysChange?.(nextKeys)
      setOwnedRange((current) => (
        current.schemaKey === schemaKey
        && current.schemaRevision === schemaRevision
        && current.indices.length === indices.length
        && current.indices.every((index, offset) => index === indices[offset])
          ? current
          : { schemaKey, schemaRevision, indices: [...indices] }
      ))
    })
  }

  const handleScroll = (event: React.UIEvent<HTMLDivElement>) => {
    if (!active) return
    const { scrollTop, clientHeight, scrollHeight } = event.currentTarget
    if (clientHeight !== viewport) return
    // At the bottom, the penultimate card can be exactly top-aligned.
    // Keep an explicit ArrowDown target there distinct from End.
    if (position.current === 'end' || Math.abs(position.current * stride - scrollTop) > 1) {
      position.current = scrollTop > 0 && scrollHeight - scrollTop <= clientHeight + 1
        ? 'end'
        : scrollTop / stride
    }
    publishVisibleIndices(virtualFieldViewportIndices(scrollTop, clientHeight, keys.length, estimateSize))
  }

  const handleKeyboardScroll = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return
    // Layout can change just before a key, ahead of ResizeObserver delivery.
    const fieldHeight = currentHeight()
    const stride = fieldHeight + CARD_GAP
    const { scrollTop, clientHeight } = event.currentTarget
    // End and the previous field can share the same two-card viewport.
    const currentIndex = position.current === 'end'
      ? keys.length - 1
      : Math.min(keys.length - 1, Math.max(0, Math.round(scrollTop / stride)))
    if (event.key === 'Tab' && !event.shiftKey) {
      // Overscan puts several offscreen controls before the visible card.
      // Enter the current field without scrolling back to those earlier rows.
      const current = event.currentTarget.querySelector(`[data-index="${currentIndex}"]`)
      const control = current?.querySelector<HTMLElement>(
        'button:enabled:not([tabindex="-1"]), input:enabled',
      )
      if (control && !control.closest('[inert]')) {
        event.preventDefault()
        control.focus()
      }
      return
    }
    const pageSize = Math.max(1, Math.floor((clientHeight + CARD_GAP) / stride))
    const targetIndex = fieldKeyboardTarget(
      event.key,
      currentIndex,
      keys.length,
      pageSize,
    )
    if (targetIndex == null) return
    event.preventDefault()
    const targetScrollTop = event.key === 'End'
      ? Math.max(0, (targetIndex + 1) * stride - clientHeight)
      : targetIndex * stride
    publishVisibleIndices(virtualFieldViewportIndices(
      targetScrollTop,
      clientHeight,
      keys.length,
      fieldHeight,
    ))
    position.current = targetIndex === keys.length - 1 ? 'end' : targetIndex
    event.currentTarget.scrollTop = targetScrollTop
  }

  return (
    <div
      ref={scrollRef}
      className="overflow-auto scrollbar-thin"
      style={{
        '--field-height': `${estimateSize}px`,
        '--field-limit': `${cardLimit}px`,
        '--field-gap': `${CARD_GAP}px`,
      } as React.CSSProperties}
      data-virtual-field-list={kind}
      data-rendered-field-keys={JSON.stringify(renderedKeys)}
      role="region"
      aria-label={`All ${kind} fields`}
      tabIndex={0}
      onKeyDown={handleKeyboardScroll}
      onScroll={handleScroll}
    >
      <div
        className="relative w-full"
        style={{ height: `${totalSize}px` }}
      >
        {active && visibleIndices.map((index) => {
          const key = keys[index]
          return (
            <div
              key={key}
              data-index={index}
              data-virtual-field-card={kind}
              data-field-key={key}
              className="absolute left-0 top-0 w-full"
              style={{ transform: `translateY(${index * stride}px)` }}
            >
              {renderCard(key)}
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function virtualFieldViewportIndices(
  scrollTop: number,
  clientHeight: number,
  count: number,
  estimateSize: number,
  overscan = 4,
): number[] {
  if (count <= 0) return []
  const stride = estimateSize + CARD_GAP
  const first = Math.max(0, Math.floor(scrollTop / stride) - overscan)
  const viewportBottom = scrollTop + Math.max(clientHeight, estimateSize)
  const last = Math.min(count - 1, Math.ceil(viewportBottom / stride) + overscan)
  return Array.from({ length: last - first + 1 }, (_, offset) => first + offset)
}

export function resolveVirtualFieldIndices(
  ownedSchemaKey: string,
  ownedSchemaRevision: number,
  ownedIndices: readonly number[],
  schemaKey: string,
  schemaRevision: number,
  count: number,
  estimateSize: number,
): number[] {
  const retained = ownedSchemaKey === schemaKey && ownedSchemaRevision === schemaRevision
    ? ownedIndices.filter((index) => index < count)
    : []
  return retained.length
    ? retained
    : virtualFieldViewportIndices(0, estimateSize, count, estimateSize)
}
