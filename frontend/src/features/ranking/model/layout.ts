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

type TraySize = { width: number; height: number; fixedTray: number; compactReview?: boolean }

const GAP = 8
const PADDING = 10
const ROW_CHROME = PADDING + 22
const MIN_THUMB = 96

function floorThumb(value: number): number {
  return Math.floor(value / THUMB_STEP) * THUMB_STEP
}

export function boardColumns(
  { width, height, compactReview }: Pick<TraySize, 'width' | 'height' | 'compactReview'>,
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
  const gap = compactReview ? 6 : GAP
  const minRowHeight = compactReview ? 140 : 176
  const visibleRows = Math.floor((height + gap - 2) / (minRowHeight + gap))
  let bestArea = 0
  for (let rows = minRows; rows <= Math.min(rankCount, visibleRows); rows++) {
    const across = Math.ceil(rankCount / rows)
    const cellHeight = (height + gap - 2) / rows - gap
    const cellWidth = (width + gap - 8) / across - gap
    const photoWidth = cellWidth - (compactReview ? 10 : 12)
    const captions = !compactReview || (cellWidth > 156 && cellHeight >= 260)
    const single = Math.min(photoWidth, cellHeight - (captions ? 78 : 54))
    const pair = Math.min(photoWidth, cellHeight / 2 - (captions ? 53 : 26))
    const area = single ** 2 + pair ** 2
    if (area > bestArea) {
      bestArea = area
      columns = across
    }
  }
  return columns
}

function preferredWidth(width: number, height: number, count: number, minThumb: number, rowChrome: number): number {
  const fit = (columns: number) => width / columns - GAP

  // Prefer the largest complete grid that doesn't add a row for just one
  // photo. If the whole set can't fit at a readable size, allow scrolling.
  const maxRows = Math.min(count, Math.floor(height / (minThumb + rowChrome)))
  let preferred = 0
  for (let rows = 1; rows <= maxRows; rows++) {
    const thumb = floorThumb(Math.min(fit(Math.ceil(count / rows)), height / rows - rowChrome))
    if (thumb < minThumb || thumb <= preferred) continue
    const columns = Math.floor(width / (thumb + GAP))
    if (preferred && count % columns === 1) continue
    preferred = thumb
  }
  if (preferred) return preferred

  // When a set just outgrows the tray, keep the rows that still fit.
  const columns = Math.max(1, Math.min(count, Math.floor(width / (minThumb + GAP))))
  return Math.min(fit(columns), height / Math.max(1, maxRows) - rowChrome)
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
  const compact = limit < 2 * (MIN_THUMB + ROW_CHROME)
  const minThumb = Math.max(44, Math.min(compact ? 72 : MIN_THUMB, maxThumb - 32))
  const available = Math.min(limit, Math.round(size.height * 0.68))
  const requested = thumbPreference ?? preferredWidth(width, available, imageCount, minThumb, rowChrome)
  const thumb = Math.min(maxThumb, Math.max(minThumb, floorThumb(requested)))
  const columns = Math.max(1, Math.min(imageCount, Math.floor(width / (thumb + GAP))))
  const rows = Math.ceil(imageCount / columns)
  const rowHeight = thumb + rowChrome
  const suggested = Math.max(rowHeight, Math.min(available, rows * rowHeight + 2))
  const height = clampUnrankedHeightPx(heightPreference ?? suggested, size.height)
  return { minThumb, maxThumb, thumb, columns, height, maxHeight }
}
