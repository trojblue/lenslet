import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { Expand, ImageOff } from 'lucide-react'
import ThumbnailImage from '../../shared/ui/ThumbnailImage'
import { FilenameText } from '../../shared/ui/FilenameText'
import type { LabeledImage } from './imageLabels'
import { rankIndexForContainerId, type RankingContainerId } from './model/containers'

type PreviewProps = {
  image: LabeledImage
  over: RankingContainerId | null
  thumbnail: (id: string) => HTMLImageElement | null | undefined
}

export function RankingDragPreview({ image, thumbnail, over }: PreviewProps) {
  const preview = useRef<HTMLCanvasElement>(null)
  const rank = over && rankIndexForContainerId(over)
  useLayoutEffect(() => {
    const canvas = preview.current
    const source = thumbnail(image.image_id)
    if (!canvas || !source) return
    // Draw the visible square once. Reloading the original for a drag overlay
    // can show a blank card under the pointer and repeat a large request.
    const crop = Math.min(source.naturalWidth, source.naturalHeight)
    const size = Math.min(crop, Math.ceil(canvas.clientWidth * window.devicePixelRatio))
    canvas.width = canvas.height = size
    canvas.getContext('2d')?.drawImage(
      source, (source.naturalWidth - crop) / 2, (source.naturalHeight - crop) / 2, crop, crop, 0, 0, size, size,
    )
  }, [image, thumbnail])
  return (
    <div className="ranking-card ranking-card-overlay" aria-hidden>
      <span className="ranking-card-image-shell"><canvas ref={preview} /></span>
      {rank != null && <span className="ranking-drop-rank">Rank {rank + 1}</span>}
    </div>
  )
}

type Props = {
  image: LabeledImage
  failed: boolean
  onFailure: () => void
  retry: () => void
  containerId: RankingContainerId
  selected: boolean
  onSelectionReady: (ready: boolean) => void
  draggable: boolean
  select: (id: string) => void
  open: (id: string) => void
  register: (id: string, element: HTMLButtonElement | null) => void
}

export function RankingCard({
  image, failed, onFailure, retry, containerId, selected, onSelectionReady, draggable, select, open, register,
}: Props) {
  const [decodedUrl, setDecodedUrl] = useState<string>()
  const decoded = decodedUrl === image.url
  const reveal = useCallback(() => setDecodedUrl(image.url), [image.url])
  useLayoutEffect(() => {
    if (selected) onSelectionReady(decoded && !failed)
  }, [selected, decoded, failed, onSelectionReady])

  function fail() {
    setDecodedUrl(undefined)
    onFailure()
  }

  const id = image.image_id
  const { label } = image
  const canDrag = draggable && decoded
  const { listeners, setNodeRef, setActivatorNodeRef, transform, isDragging, activeIndex, index, items, over } = useSortable({
    id,
    data: { containerId, label },
    disabled: !canDrag,
    transition: null,
    animateLayoutChanges: () => false,
  })
  // Sorting within the same list already previews the new order.
  const insert = activeIndex >= 0 ? undefined
    : over?.id === id ? 'before'
    : over?.id === containerId && index === items.length - 1 ? 'after'
    : undefined
  return (
    <article
      className={`ranking-card${selected ? ' is-selected' : ''}${isDragging ? ' is-dragging' : ''}`}
      data-image-id={id}
      data-insert={insert}
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform) }}
    >
      <button
        type="button"
        className="ranking-card-select"
        ref={(element) => {
          setActivatorNodeRef(element)
          register(id, element)
        }}
        title={image.source_path}
        data-draggable={canDrag}
        tabIndex={selected ? 0 : -1}
        aria-keyshortcuts="ArrowLeft ArrowRight Enter"
        aria-pressed={selected}
        aria-label={failed ? `Retry loading ${label}` : `Select ${label}`}
        onClick={() => {
          if (failed) retry()
          select(id)
        }}
        onDoubleClick={() => {
          // A second tap at a newly occupied rank can synthesize a double click.
          if (window.matchMedia('(pointer: fine)').matches) open(id)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !failed) {
            event.preventDefault()
            open(id)
          }
        }}
        {...listeners}
      >
        <span className="ranking-card-image-shell" aria-busy={!failed && !decoded}>
          {failed ? (
            <span className="ranking-card-error"><ImageOff size={17} aria-hidden />Retry</span>
          ) : (
            <ThumbnailImage
              src={image.url}
              alt=""
              decoded={decoded}
              draggable={false}
              onReady={reveal}
              onError={fail}
            />
          )}
        </span>
        <span className="ranking-card-label"><FilenameText name={label} thumbnail /></span>
      </button>
      <button
        type="button"
        className="ranking-card-fullscreen"
        tabIndex={selected ? 0 : -1}
        onClick={() => open(id)}
        aria-label={`Open ${label} fullscreen`}
        title="Open fullscreen (Enter)"
      >
        <Expand size={16} aria-hidden />
      </button>
    </article>
  )
}
