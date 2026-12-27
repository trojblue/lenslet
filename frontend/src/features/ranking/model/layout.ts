export const RANKING_SPLITTER_HEIGHT_PX = 10
export const RANKING_MIN_UNRANKED_HEIGHT_PX = 120
export const RANKING_MIN_RANKS_HEIGHT_PX = 180
export const THUMB_STEP = 4

function toFiniteNumber(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback
}

export function clampUnrankedHeightPx(
  requestedTopPx: number,
  totalHeightPx: number,
  options?: {
    minTopPx?: number
    minBottomPx?: number
    splitterPx?: number
  },
): number {
  const splitterPx = Math.max(
    0,
    Math.trunc(toFiniteNumber(options?.splitterPx ?? RANKING_SPLITTER_HEIGHT_PX, 0)),
  )
  const minTopPx = Math.max(
    0,
    Math.trunc(toFiniteNumber(options?.minTopPx ?? RANKING_MIN_UNRANKED_HEIGHT_PX, 0)),
  )
  const minBottomPx = Math.max(
    0,
    Math.trunc(toFiniteNumber(options?.minBottomPx ?? RANKING_MIN_RANKS_HEIGHT_PX, 0)),
  )

  const total = Math.max(0, Math.trunc(toFiniteNumber(totalHeightPx, 0)))
  const available = Math.max(0, total - splitterPx)
  if (available === 0) return 0

  const maxTop = Math.max(0, available - minBottomPx)
  const minTop = Math.min(minTopPx, maxTop)
  const requested = Math.trunc(toFiniteNumber(requestedTopPx, minTop))
  return Math.min(maxTop, Math.max(minTop, requested))
}

type TraySize = { width: number; height: number; fixedTray: number }

const GAP = 8
const PADDING = 10
const ROW_CHROME = PADDING + 22
const MIN_THUMB = 96

function floorThumb(value: number): number {
  return Math.floor(value / THUMB_STEP) * THUMB_STEP
}

export function boardColumns(
  { width, height }: Pick<TraySize, 'width' | 'height'>,
  rankCount: number,
  complete: boolean,
): number {
  // Balance wrapped rows so a ten-image set doesn't leave rank ten by itself.
  const minWidth = complete ? 108 : 72
  // Compact review fits up to five 44px photos with 10px padding and a
  // 6px gap. The board's outer padding takes 2px more than the last gap.
  const compactColumns = complete ? Math.min(5, Math.floor((width - 2) / 60)) : 0
  const maxColumns = Math.max(1, compactColumns, Math.floor(width / (minWidth + GAP)))
  const minRows = Math.max(1, Math.ceil(rankCount / maxColumns))
  let columns = Math.ceil(rankCount / minRows)
  if (!complete) return columns

  // The completed board can use the whole workspace. Compare the photo area
  // for a single image and a pair, keeping the layout stable as ties change.
  const visibleRows = Math.floor((height + GAP - 2) / (176 + GAP))
  let bestArea = 0
  for (let rows = minRows; rows <= Math.min(rankCount, visibleRows); rows++) {
    const across = Math.ceil(rankCount / rows)
    const cellHeight = (height + GAP - 2) / rows - GAP
    const photoWidth = width / across - GAP - 12
    const single = Math.min(photoWidth, cellHeight - 78)
    const pair = Math.min(photoWidth, cellHeight / 2 - 53)
    const area = single ** 2 + pair ** 2
    if (area > bestArea) {
      bestArea = area
      columns = across
    }
  }
  return columns
}

function preferredWidth(width: number, height: number, count: number): number {
  const fit = (columns: number) => width / columns - GAP
  if (width < 576) return fit(Math.min(count, width < 480 ? 2 : 3))

  // Prefer the largest complete grid that doesn't add a row for just one
  // photo. If the whole set can't fit at a readable size, allow scrolling.
  const maxRows = Math.min(count, Math.floor(height / (MIN_THUMB + ROW_CHROME)))
  let preferred = 0
  for (let rows = 1; rows <= maxRows; rows++) {
    const thumb = floorThumb(Math.min(fit(Math.ceil(count / rows)), height / rows - ROW_CHROME))
    if (thumb < MIN_THUMB || thumb <= preferred) continue
    const columns = Math.floor(width / (thumb + GAP))
    if (preferred && count % columns === 1) continue
    preferred = thumb
  }
  return preferred || 176
}

// Use the original set size so the grid and divider stay put as photos move.
// A short window only clamps the visible values, never the saved preferences.
export function trayLayout(
  size: TraySize,
  imageCount: number,
  heightPreference: number | null,
  thumbPreference: number | null,
) {
  const width = size.width - PADDING + GAP
  const maxHeight = clampUnrankedHeightPx(size.height, size.height)
  const limit = size.fixedTray || clampUnrankedHeightPx(heightPreference ?? maxHeight, size.height)
  const rowChrome = limit <= 142 ? PADDING : ROW_CHROME
  const maxThumb = Math.max(44, floorThumb(Math.min(1560, width - GAP, limit - rowChrome)))
  const minThumb = Math.max(44, Math.min(MIN_THUMB, maxThumb - 32))
  const available = Math.min(limit, Math.round(size.height * 0.68))
  const requested = thumbPreference ?? preferredWidth(width, available, imageCount)
  const thumb = Math.min(maxThumb, Math.max(minThumb, floorThumb(requested)))
  const columns = Math.max(1, Math.min(imageCount, Math.floor(width / (thumb + GAP))))
  const rows = Math.ceil(imageCount / columns)
  const rowHeight = thumb + rowChrome
  const suggested = Math.max(rowHeight, Math.min(available, rows * rowHeight + 2))
  const height = clampUnrankedHeightPx(heightPreference ?? suggested, size.height)
  return { minThumb, maxThumb, thumb, columns, height, maxHeight }
}
