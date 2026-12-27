import { useState } from 'react'
import { clampGridItemSize, GRID_ITEM_SIZE_CONTRACT } from '../../../lib/gridItemSize'

type ThumbnailSizeProps = {
  size?: number
  onChange: (size: number) => void
}

export default function ThumbnailSize({ size = GRID_ITEM_SIZE_CONTRACT.default, onChange }: ThumbnailSizeProps) {
  const [hint, setHint] = useState<'touch' | 'dismissed'>()
  const { min, max, step } = GRID_ITEM_SIZE_CONTRACT
  // A pinch can leave the target between ticks. Report that size until
  // the next range interaction, which the browser snaps to a step.
  const value = Math.round(clampGridItemSize(size))
  return (
    <div className="thumbnail-size">
      <input
        type="range"
        data-toolbar-control="thumbnail-size"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-valuetext={`Target size ${value} pixels`}
        onChange={(event) => onChange(event.target.valueAsNumber)}
        onKeyDown={(event) => setHint(event.key === 'Escape' ? 'dismissed' : undefined)}
        onBlur={() => setHint(undefined)}
        onTouchStart={() => setHint('touch')}
        onTouchEnd={() => setHint(undefined)}
        onTouchCancel={() => setHint(undefined)}
        className="zoom-slider"
        aria-label="Thumbnail size"
        title="Thumbnail size"
      />
      <span className="thumbnail-target" aria-hidden data-hint={hint}>
        <span>Target size </span>{value} px
      </span>
    </div>
  )
}
