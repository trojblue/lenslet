import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ImageOff, RotateCw } from 'lucide-react'
import { thumbCache } from '../../../lib/blobCache'
import { markFirstThumbnailRendered } from '../../../lib/browseHotpath'
import type { ImageDimensions } from '../../../lib/fetcher'
import { mediaErrorSummary, type MediaResourceError } from '../../../lib/mediaResourceState'
import { ThumbnailPriorityContext, useThumbnailResource } from '../hooks/useThumbnailResource'
import type { ThumbnailSize } from '../model/thumbnailSize'
import { thumbnailObjectUrlCache } from '../model/thumbnailObjectUrlCache'
import MediaErrorMessage from '../../../shared/ui/MediaErrorMessage'
import ThumbnailImage from '../../../shared/ui/ThumbnailImage'

interface ThumbCardProps {
  cellId: string
  path: string
  name: string
  selected?: boolean
  highlighted?: boolean
  highlightKey?: string | null
  selectionOrder?: number | null
  tabIndex: number
  onReveal: (size?: ImageDimensions) => void
  displayW?: number
  displayH?: number
  size: ThumbnailSize
  fit?: 'contain'
  paused: boolean
  demand: boolean
}

export default function ThumbCard({
  cellId,
  path,
  name,
  selected,
  highlighted,
  highlightKey,
  selectionOrder = null,
  tabIndex,
  onReveal,
  displayW,
  displayH,
  size,
  fit,
  paused,
  demand,
}: ThumbCardProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [retryError, setRetryError] = useState<MediaResourceError | null>(null)
  const retryFocused = useRef(false)
  const retryClick = useRef(false)

  // Retain settled pixels while the incoming result owns the network slots.
  const rowPriority = useContext(ThumbnailPriorityContext)
  const priority = demand ? 'demand' : rowPriority
  const { resource, markFailed } = useThumbnailResource(path, paused ? undefined : priority, size)
  const url = resource.status === 'ready' ? resource.url : null
  // A cached blob URL can outlive its decoded <img>. A newly mounted node
  // must finish its own decode before the filename and actions appear.
  // A refresh can retire the URL while its pixels are still on screen.
  // Keep the measurement with the decoded photo until its replacement is ready.
  const [photo, setPhoto] = useState<{ url: string; size?: ImageDimensions }>()
  const decoded = !!url && url === photo?.url
  const reveal = useCallback(() => {
    if (url) setPhoto({ url, size: thumbnailObjectUrlCache.peekDimensions(path, url) })
  }, [path, url])
  const error = resource.status === 'error' ? resource.error : null
  const retrying = !!retryError && !error && !decoded
  const visibleError = retrying ? retryError : error
  const errorMessage = visibleError ? mediaErrorSummary(visibleError) : ''
  const mediaState = url && !decoded ? 'decoding' : resource.status
  const recoverable = resource.status === 'error' && resource.error.retryable ? resource : null

  useLayoutEffect(() => {
    if (decoded || visibleError) onReveal(decoded ? photo.size : undefined)
  }, [decoded, visibleError, photo, onReveal])

  const retry = useCallback(() => {
    if (!recoverable) return
    setRetryError(recoverable.error)
    recoverable.retry()
  }, [recoverable])

  useEffect(() => {
    if (!paused && recoverable) return thumbCache.onAvailable(path, retry)
  }, [path, paused, recoverable, retry])

  useLayoutEffect(() => {
    if (!retryError || retrying) return
    // Keep focus on Retry while pending. Return to the tile only when its
    // button disappears and the user hasn't moved to another control.
    if (retryFocused.current && document.activeElement === document.body) {
      hostRef.current?.closest<HTMLElement>('[role="gridcell"]')?.focus({ preventScroll: true })
    }
    setRetryError(null)
  }, [retryError, retrying])

  function isolateRetryClick(event: React.MouseEvent) {
    // The image can replace Retry between the two clicks of a double click.
    if (event.detail < 2) retryClick.current = false
    else if (retryClick.current) event.stopPropagation()
  }

  useEffect(() => {
    if (decoded && !paused && rowPriority === 'visible') markFirstThumbnailRendered(path)
  }, [decoded, path, paused, rowPriority])

  const cardClassName = [
    'thumb-card absolute inset-0 bg-surface overflow-hidden select-none',
    selected ? 'is-selected' : '',
    highlighted ? 'thumb-updated-ring' : '',
  ].filter(Boolean).join(' ')

  return (
    <div 
      ref={hostRef} 
      data-highlight-key={highlightKey ?? undefined}
      className={cardClassName}
      data-media-state={retrying ? 'retrying' : error ? 'error' : mediaState}
      aria-busy={!decoded && !visibleError || undefined}
      onClick={isolateRetryClick}
      onDoubleClick={isolateRetryClick}
    >
      {url && !error ? (
        <ThumbnailImage
          className={`w-full h-full ${fit === 'contain' ? 'object-contain' : 'object-cover'} block pointer-events-none select-none ${decoded ? 'opacity-100' : 'opacity-0'}`}
          src={url}
          prepared={resource.status === 'ready' ? resource.image : undefined}
          alt={name}
          loading="eager"
          decoded={decoded}
          onReady={reveal}
          onError={markFailed}
          width={displayW ? Math.round(displayW) : undefined}
          height={displayH ? Math.round(displayH) : undefined}
        />
      ) : null}
      <div id={`status-${cellId}`} className="contents">
        {selectionOrder !== null && (
          <div className="grid-selection-order-badge">
            <span className="sr-only">Selection </span>{selectionOrder + ' '}
          </div>
        )}
        {visibleError && (
          <div
            className="media-error-overlay media-error-overlay-thumb"
            role="status"
            title={errorMessage}
          >
            <div className="media-error-title">{retrying ? 'Retrying…' : 'Thumbnail failed'}</div>{' '}
            <MediaErrorMessage id={`error-${cellId}`} className="media-error-message" tabIndex={tabIndex}>
              {errorMessage}
            </MediaErrorMessage>{' '}
            {visibleError.retryable ? (
              <button
                type="button"
                className="btn btn-xs"
                aria-label="Retry"
                aria-describedby={`name-${cellId} error-${cellId}`}
                aria-disabled={retrying || undefined}
                aria-busy={retrying || undefined}
                tabIndex={tabIndex}
                onFocus={() => { retryFocused.current = true }}
                onBlur={() => { retryFocused.current = false }}
                onKeyDown={(event) => {
                  if (event.repeat && event.key === 'Enter') event.preventDefault()
                }}
                onClick={(event) => {
                  event.stopPropagation()
                  if (event.detail > 1 || !recoverable) return
                  retryClick.current = event.detail > 0
                  retry()
                }}
              >
                <RotateCw className="thumbnail-error-icon" size={15} aria-hidden />
                <span>Retry</span>
              </button>
            ) : <ImageOff className="thumbnail-error-icon" size={16} aria-label={errorMessage} />}{' '}
          </div>
        )}
      </div>
    </div>
  )
}
