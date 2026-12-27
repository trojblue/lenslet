import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { BrowseItemPayload } from '../../../lib/types'
import { buildComparePairKey } from '../compareAutoFit'
import { comparePairCanCommit } from '../comparePresentation'
import type { CompareSide } from './useCompareImage'

type ComparePair = {
  key: string
  a: CompareSide
  b: CompareSide
  index: number
  total: number
}

// A retry may have a decoded preview. Keep the recovery control in place
// until the new original succeeds or fails.
function retainRetry(previous: CompareSide, target: CompareSide): CompareSide {
  if (previous.retry && !target.error && !target.unsupported && target.resource?.kind !== 'full') {
    return { ...previous, retrying: true }
  }
  return target
}

// The same photo can switch sides, or stay visible while a different pair
// loads. Keep one decoder and one mounted image per path across both pairs.
export function useComparePair(
  aItem: BrowseItemPayload | null,
  bItem: BrowseItemPayload | null,
  index: number,
  total: number,
) {
  const [sides, setSides] = useState(() => new Map<string, CompareSide>())
  const register = useCallback((path: string, side: CompareSide | null) => {
    setSides((previous) => {
      const next = new Map(previous)
      if (side) next.set(path, side)
      else next.delete(path)
      return next
    })
  }, [])
  const last = useRef<ComparePair | null>(null)
  const targetKey = buildComparePairKey(aItem?.path ?? null, bItem?.path ?? null)
  const previous = last.current
  const a = aItem && sides.get(aItem.path)
  const b = bItem && sides.get(bItem.path)
  let pair = targetKey ? previous : null
  if (targetKey && a && b) {
    const left = previous?.key === targetKey ? retainRetry(previous.a, a) : a
    const right = previous?.key === targetKey ? retainRetry(previous.b, b) : b
    if (comparePairCanCommit(left, right)) pair = { key: targetKey, a: left, b: right, index, total }
  }
  useLayoutEffect(() => { last.current = pair }, [pair])

  const layers = new Map<string, BrowseItemPayload>()
  for (const item of [pair?.a.item, pair?.b.item, aItem, bItem]) {
    if (item) layers.set(item.path, item)
  }
  return { pair, targetKey, register, layers: Array.from(layers.values()) }
}
