import { useEffect, useLayoutEffect, useRef } from 'react'
import { api, type FullFilePrefetchContext } from '../../api/client'
import { thumbnailPreview } from '../../api/media'
import { canPrefetchViewerFile } from '../../features/browse/model/prefetchPolicy'
import { thumbnailObjectUrlCache } from '../../features/browse/model/thumbnailObjectUrlCache'
import { directOriginalImageUrl } from '../../features/media/originalImageResource'
import { fileCache, previewCache, thumbCache } from '../../lib/blobCache'
import type { BrowseItemPayload } from '../../lib/types'
import type { Size } from '../../lib/imageTransform'
import { previewSizeFor } from '../../lib/previewSize'

type Media = FullFilePrefetchContext | 'preview'
type Request = { controller: AbortController; media: Media | null; retried: boolean }

export function allowsPrefetch(path: string, compressed: boolean) {
  return thumbCache.canPrefetch(path) && (compressed ? previewCache : fileCache).canPrefetch(path)
    && !thumbnailObjectUrlCache.isNoStore(path)
}

function eligibleMedia(context: Media, item: BrowseItemPayload | undefined, proxy: boolean) {
  if (item?.original_media?.mode === 'unsupported') return null
  if (context !== 'preview' && directOriginalImageUrl(item, proxy)) return null
  return context
}

export function useOverlayPrefetch({
  scope, context, neighbors, next, items, proxyHttpOriginals, pending, previewFrame,
}: {
  scope: string
  context: Media
  neighbors: readonly string[]
  next?: string
  items: ReadonlyMap<string, BrowseItemPayload> | null
  proxyHttpOriginals: boolean
  pending?: string | null
  previewFrame?: Size
}) {
  // Share an already transferred copy with the Inspector and the covered
  // return row before either asks the server to read a remote original again.
  useLayoutEffect(() => {
    if (context !== 'preview' || !pending || !previewFrame) return
    const item = items?.get(pending)
    const source = item?.original_media?.source_kind
    if (source !== 'http' && source !== 's3') return
    const preview = thumbnailPreview(pending, previewSizeFor(item, previewFrame))
    if (preview) thumbnailObjectUrlCache.offerPreview(preview)
  }, [context, pending, items, previewFrame, scope])

  const requests = useRef(new Map<string, Request>())
  const forecast = useRef<{ paths: readonly string[]; previous?: readonly string[] }>()
  useEffect(() => {
    const active = requests.current
    return () => {
      for (const { controller } of active.values()) controller.abort()
      active.clear()
      forecast.current = undefined
    }
  }, [context, scope, proxyHttpOriginals])

  useEffect(() => {
    const active = requests.current
    // Generating a preview may read the entire source. Allow one large or
    // unknown-size preview in the direction of travel. Keep the wider window
    // for known small images, including when the reviewer changes direction.
    const targets = !items || context === 'compare' ? neighbors : neighbors.filter(path =>
      canPrefetchViewerFile(path === next ? context : 'viewer', items.get(path)?.size))
    // Only a viewer step keeps the prior window. An in-place change to
    // the eligible neighbors or closing the viewer clears that history.
    const prior = forecast.current?.paths
    if (!items || context === 'compare') forecast.current = undefined
    else if (prior?.length !== targets.length || targets.some((path, i) => path !== prior[i])) {
      forecast.current = { paths: targets, previous: pending ? prior : undefined }
    }
    const previous = forecast.current?.previous
    // Neighbors overlap as the viewer advances. Keep the new target's
    // download alive until the viewer has consumed it, even on a fast repeat.
    for (const [path, request] of active) {
      if (items && (path === pending || targets.includes(path))) continue
      request.controller.abort()
      if (!previous?.includes(path)) active.delete(path)
    }
    // The selected image gets the first transfer. Start no new work until
    // its decoded pixels are visible in the requested mode.
    if (!items || pending) return
    for (const path of targets) {
      if (!allowsPrefetch(path, context === 'preview')) continue
      const item = items.get(path)
      const media = eligibleMedia(context, item, proxyHttpOriginals)
      const existing = active.get(path)
      if (existing?.media === media && !existing.controller.signal.aborted) continue
      // Allow one look back and return. Further reversals over the same
      // pair would restart both outer downloads on every step.
      const retried = !!previous && !!existing?.controller.signal.aborted
      if (retried && existing?.retried) continue
      existing?.controller.abort()
      const controller = new AbortController()
      active.set(path, { controller, media, retried })
      if (media === 'preview') {
        void api.prefetchPreview(path, controller.signal, previewFrame && previewSizeFor(item, previewFrame))
      } else if (media) void api.prefetchFile(path, media, controller.signal)
      // Remote thumbnails may require a second full read of the same source.
      if (context === 'compare' || item?.original_media?.source_kind === 'local') {
        api.prefetchThumb(path, controller.signal)
      }
    }
  }, [context, items, neighbors, next, pending, proxyHttpOriginals, scope, previewFrame])
}
