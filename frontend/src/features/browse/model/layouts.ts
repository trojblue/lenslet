import { GRID_ITEM_SIZE_CONTRACT } from '../../../lib/gridItemSize'

export type LayoutResult = { columns: number; cellW: number; mediaH: number; rowH: number }

type LayoutOptions = {
  containerW: number
  gap: number
  targetCell: number
  aspect: { w: number; h: number }
  captionH: number
}

export type Layout = (opts: LayoutOptions) => LayoutResult

export function flatLayout({ containerW, gap, targetCell, aspect, captionH }: LayoutOptions): LayoutResult {
  // The slider sets a target. In a split window, two slightly smaller
  // photos can be much closer to it than a single full-width photo.
  const widthFor = (count: number) => (containerW - gap * (count - 1)) / count
  const count = Math.max(1, Math.floor((containerW + gap) / (targetCell + gap)))
  const smaller = widthFor(count + 1)
  const closer = targetCell - smaller < widthFor(count) - targetCell
  const columns = closer && smaller >= GRID_ITEM_SIZE_CONTRACT.min ? count + 1 : count
  const cellW = widthFor(columns)
  const mediaH = (cellW * aspect.h) / aspect.w
  const rowH = mediaH + captionH + gap
  return { columns, cellW, mediaH, rowH }
}
