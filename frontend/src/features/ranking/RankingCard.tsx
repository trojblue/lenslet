import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { Expand, ImageOff } from 'lucide-react'
import ThumbnailImage from '../../shared/ui/ThumbnailImage'
import { FilenameText } from '../../shared/ui/FilenameText'
import type { LabeledImage } from './imageLabels'
import type { RankingContainerId } from './model/containers'

type PreviewProps = {
  image: LabeledImage
  thumbnail: (id: string) => HTMLImageElement | null | undefined
}

export function RankingDragPreview({ image, thumbnail }: PreviewProps) {
  const preview = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const canvas = preview.current
    const source = thumbnail(image.image_id)
    if (!canvas || !source) return
    // Draw the visible square once. Reloading the original for a drag overlay
    // can show a blank card under the pointer and repeat a large request.
    const crop = Math.min(source.naturalWidth, source.naturalHeight)
    const size = Math.min(crop, Math.ceil(source.clientWidth * window.devicePixelRatio))
    canvas.width = canvas.height = size
    canvas.getContext('2d')?.drawImage(
      source, (source.naturalWidth - crop) / 2, (source.naturalHeight - crop) / 2, crop, crop, 0, 0, size, size,
    )
  }, [image, thumbnail])
  return (
    <div className="ranking-card ranking-card-overlay" aria-hidden>
      <span className="ranking-card-image-shell"><canvas ref={preview} /></span>
      <span className="ranking-card-label"><FilenameText name={image.label} /></span>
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

  function fail(element: HTMLImageElement) {
    if (!element.isConnected) return
    setDecodedUrl(undefined)
    onFailure()
  }
  async function decode(element: HTMLImageElement) {
    try {
      await element.decode()
      if (element.isConnected) reveal()
    } catch {
      fail(element)
    }
  }

  const id = image.image_id
  const { label } = image
  const canDrag = draggable && decoded
  const { listeners, setNodeRef, setActivatorNodeRef, transform, isDragging } = useSortable({
    id,
    data: { containerId, label },
    disabled: !canDrag,
    transition: null,
    animateLayoutChanges: () => false,
  })
  return (
    <article
      className={`ranking-card${selected ? ' is-selected' : ''}${isDragging ? ' is-dragging' : ''}`}
      data-image-id={id}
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
              onLoad={decode}
              onRestore={reveal}
              onError={fail}
            />
          )}
        </span>
        <span className="ranking-card-label"><FilenameText name={label} /></span>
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
