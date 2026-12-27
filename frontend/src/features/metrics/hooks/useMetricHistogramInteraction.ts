import { useCallback, useRef, useState } from 'react'
import type {
  MutableRefObject,
  PointerEvent as ReactPointerEvent,
} from 'react'
import type { MetricBounds } from '../../../lib/types'
import { histogramValueAt, normalizeRange, type Range } from '../model/histogram'
import { usePrepaintEffect } from '../model/facetPresentation'

export interface HistogramDomain {
  min: number
  max: number
}

interface PointerRect {
  left: number
  width: number
}

interface PointerUpOutcome {
  commitRange: Range | null
  shouldClear: boolean
}

interface UseMetricHistogramInteractionArgs {
  metricKey: string
  domain: HistogramDomain | null
  activeRange: MetricBounds | null
  onChangeRange: (range: Range | null) => void
}

interface UseMetricHistogramInteractionResult {
  svgRef: MutableRefObject<SVGSVGElement | null>
  hoverValue: number | null
  displayRange: MetricBounds | null
  onPointerDown: (event: ReactPointerEvent<SVGSVGElement>) => void
  onPointerMove: (event: ReactPointerEvent<SVGSVGElement>) => void
  onPointerUp: (event: ReactPointerEvent<SVGSVGElement>) => void
  onPointerCancel: (event: ReactPointerEvent<SVGSVGElement>) => void
  onPointerLeave: () => void
}

type Drag = {
  pointerId: number
  startValue: number
  startX: number
  moved: boolean
}

export function histogramValueFromClientX(clientX: number, rect: PointerRect, domain: HistogramDomain): number {
  return histogramValueAt((clientX - rect.left) / rect.width, domain)
}

export function didPointerDrag(startClientX: number | null, clientX: number, thresholdPx = 4): boolean {
  if (startClientX == null) return false
  return Math.abs(clientX - startClientX) >= thresholdPx
}

export function rangeFromDrag(startValue: number | null, value: number): Range {
  return normalizeRange(startValue ?? value, value)
}

export function resolvePointerUpOutcome(
  dragMoved: boolean,
  pointerValue: number | null,
  dragStartValue: number | null,
  activeRange: MetricBounds | null
): PointerUpOutcome {
  if (dragMoved && pointerValue != null) {
    return { commitRange: rangeFromDrag(dragStartValue, pointerValue), shouldClear: false }
  }
  return { commitRange: null, shouldClear: activeRange != null }
}

export function useMetricHistogramInteraction({
  metricKey,
  domain,
  activeRange,
  onChangeRange,
}: UseMetricHistogramInteractionArgs): UseMetricHistogramInteractionResult {
  const [dragRange, setDragRange] = useState<Range | null>(null)
  const [dragging, setDragging] = useState(false)
  const dragRef = useRef<Drag | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)
  const [hoverValue, setHoverValue] = useState<number | null>(null)

  const displayRange = dragRange ?? activeRange

  const cancelDrag = useCallback(() => {
    const drag = dragRef.current
    dragRef.current = null
    if (drag && svgRef.current?.hasPointerCapture(drag.pointerId)) {
      svgRef.current.releasePointerCapture(drag.pointerId)
    }
    setDragging(false)
    setDragRange(null)
    setHoverValue(null)
  }, [])

  usePrepaintEffect(cancelDrag, [cancelDrag, metricKey, domain?.min, domain?.max])

  usePrepaintEffect(() => {
    if (!dragging) return
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !dragRef.current) return
      event.preventDefault()
      event.stopPropagation()
      cancelDrag()
    }
    window.addEventListener('keydown', onEscape, true)
    return () => window.removeEventListener('keydown', onEscape, true)
  }, [cancelDrag, dragging])

  const readPointerValue = (clientX: number): number | null => {
    if (!domain) return null
    const rect = svgRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return null
    return histogramValueFromClientX(clientX, { left: rect.left, width: rect.width }, domain)
  }

  const onPointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (!domain || !event.isPrimary || event.button !== 0 || dragRef.current) return
    event.preventDefault()
    const value = readPointerValue(event.clientX)
    if (value == null) return
    dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startValue: value, moved: false }
    setDragging(true)
    setHoverValue(value)
    svgRef.current?.setPointerCapture(event.pointerId)
  }

  const onPointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current
    if (!event.isPrimary || (drag && drag.pointerId !== event.pointerId)) return
    const value = readPointerValue(event.clientX)
    setHoverValue(value)
    if (!drag || value == null) return
    if (!drag.moved && !didPointerDrag(drag.startX, event.clientX)) return
    drag.moved = true
    setDragRange(rangeFromDrag(drag.startValue, value))
  }

  const onPointerUp = (event: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    setDragging(false)
    setDragRange(null)
    const value = readPointerValue(event.clientX)
    if (value == null) return
    const outcome = resolvePointerUpOutcome(
      drag.moved || didPointerDrag(drag.startX, event.clientX),
      value,
      drag.startValue,
      activeRange
    )
    if (outcome.commitRange) {
      setHoverValue(value)
      onChangeRange(outcome.commitRange)
    } else if (outcome.shouldClear) {
      onChangeRange(null)
    }
  }

  return {
    svgRef,
    hoverValue,
    displayRange,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel: (event) => {
      if (dragRef.current?.pointerId === event.pointerId) cancelDrag()
    },
    onPointerLeave: () => setHoverValue(null),
  }
}
