import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useItemDetail, useSidecar } from '../../../api/items'
import { api } from '../../../api/client'
import { thumbCache } from '../../../lib/blobCache'
import { useLatestRef } from '../../../shared/hooks/useLatestRef'
import {
  mediaErrorFromUnknown,
  mediaErrorSummary,
  thumbnailDecodeError,
} from '../../../lib/mediaResourceState'
import type { BrowseItemPayload, Sidecar } from '../../../lib/types'
import { decodeThumbnailBeforeReveal } from '../../browse/model/thumbnailReveal'
import {
  thumbnailObjectUrlCache,
  type ThumbnailObjectUrlLease,
} from '../../browse/model/thumbnailObjectUrlCache'
import {
  buildInspectorTargetCandidate,
  inspectorIdentity,
  inspectorPresentationIsTransitioning,
  selectInspectorPresentation,
  type InspectorDependency,
  type InspectorMetadataPresentation,
  type InspectorPresentationSnapshot,
  type InspectorPreviewPresentation,
  type StoredInspectorPresentation,
} from '../model/inspectorPresentation'
import { useInspectorSingleMetadata, useMetadataLoadingCopy } from './useInspectorSingleMetadata'

type PreviewCandidate =
  | { path: null; status: 'idle' }
  | { path: string; status: 'pending'; resourceKey: string }
  | { path: string; status: 'staging'; resourceKey: string; url: string }
  | { path: string; status: 'ready'; resourceKey: string; url: string }
  | { path: string; status: 'error'; resourceKey: string; message: string; retry: (() => void) | null }

type InspectorPreviewStage = Extract<PreviewCandidate, { status: 'staging' | 'ready' }>

export type InspectorViewerStatus = {
  readyFor: string | null
  hasFilename: boolean
}

export type InspectorPresentationProps = {
  // Undefined outside Viewer, null until its first photo or error is presented.
  presentedViewer?: string | null
  onViewerStatus?: (status: InspectorViewerStatus | undefined) => void
  repeatFrom?: string
  waitForGallery: boolean
  onPendingRefreshChange?: (pending: { resetKey: string; path: string } | null) => void
}

type UseInspectorPresentationParams = InspectorPresentationProps & {
  path: string | null
  selectedPaths: string[]
  comparePaths: string[]
  items: BrowseItemPayload[]
  similarityScore?: number
  scopeKey: string
  resetKey: string
  visible: boolean
  autoloadMetadata: boolean
}

type UseInspectorPresentationResult = {
  presentation: InspectorPresentationSnapshot | null
  requestedIdentity: string | null
  transitioning: boolean
  sidecarRetrying: boolean
  previewRetrying: boolean
  metadataPending: boolean
  showLoadingCopy: boolean
  previewRef: RefObject<HTMLImageElement>
  previewStage: InspectorPreviewStage | null
  decodeTargetPreview: (image: HTMLImageElement, stage: InspectorPreviewStage) => void
  failTargetPreview: (stage: InspectorPreviewStage) => void
  setTargetShowPilInfo: ReturnType<typeof useInspectorSingleMetadata>['setShowPilInfo']
  fetchTargetMetadata: ReturnType<typeof useInspectorSingleMetadata>['fetchMetadata']
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message
  return fallback
}

function previewKey(resetKey: string, path: string): string {
  return JSON.stringify([resetKey, path])
}

function useDecodedInspectorPreview(
  path: string | null,
  enabled: boolean,
  retainedKey: string | null,
  resetKey: string,
  previewRef: RefObject<HTMLImageElement>,
): {
  candidate: PreviewCandidate
  stage: InspectorPreviewStage | null
  decodeStage: (image: HTMLImageElement, stage: InspectorPreviewStage) => void
  failStage: (stage: InspectorPreviewStage) => void
} {
  const leasesRef = useRef(new Map<string, ThumbnailObjectUrlLease>())
  const [retryToken, setRetryToken] = useState(0)
  const retry = useCallback(() => setRetryToken((token) => token + 1), [])
  const [candidate, setCandidate] = useState<PreviewCandidate>({ path: null, status: 'idle' })
  // The shared cache evicts by folder path. Keep request generations local
  // so the previous lease survives until its replacement has decoded.
  const resourceKey = path ? previewKey(resetKey, path) : null

  // A newer request may already be queued when the previous decode
  // resolves. Settle only the exact stage still in the state queue.
  const candidateRef = useLatestRef(candidate)
  const failStage = useCallback((stage: InspectorPreviewStage) => {
    if (stage.status !== 'staging' || candidateRef.current !== stage) return
    const lease = leasesRef.current.get(stage.resourceKey)
    if (lease?.borrowed && lease.url === stage.url) {
      thumbnailObjectUrlCache.discard(stage.path, lease.url)
      lease.release()
      leasesRef.current.delete(stage.resourceKey)
      retry()
      return
    }
    setCandidate((current) => current !== stage ? current : {
      path: stage.path,
      status: 'error',
      resourceKey: stage.resourceKey,
      message: mediaErrorSummary(thumbnailDecodeError),
      retry,
    })
  }, [candidateRef, retry])

  const decodeStage = useCallback((image: HTMLImageElement, stage: InspectorPreviewStage) => {
    void decodeThumbnailBeforeReveal(image).then(() => {
      if (!image.naturalWidth || !image.naturalHeight) return failStage(stage)
      setCandidate((current) => current === stage && stage.status === 'staging'
        ? { ...stage, status: 'ready' }
        : current)
    }).catch(() => failStage(stage))
  }, [failStage])

  useEffect(() => {
    if (candidate.status !== 'error') return
    const failedLease = leasesRef.current.get(candidate.resourceKey)
    if (!failedLease) return
    thumbnailObjectUrlCache.discard(candidate.path, failedLease.url)
    failedLease.release()
    leasesRef.current.delete(candidate.resourceKey)
  }, [candidate])

  useEffect(() => {
    for (const [leasedKey, lease] of leasesRef.current) {
      if (leasedKey === resourceKey || leasedKey === retainedKey) continue
      lease.release()
      leasesRef.current.delete(leasedKey)
    }
  }, [resourceKey, retainedKey])

  useEffect(() => {
    if (!path || !resourceKey || !enabled) return
    const existingLease = leasesRef.current.get(resourceKey)
      ?? thumbnailObjectUrlCache.acquireExisting(path)
    if (existingLease && !leasesRef.current.has(resourceKey)) {
      leasesRef.current.set(resourceKey, existingLease)
    }
    if (existingLease) {
      // Returning to the retained photo reuses its decoded node. No new
      // candidate mounts for that URL, so there won't be another load event.
      const image = previewRef.current
      const reused = image?.currentSrc === existingLease.url && image.complete && image.naturalWidth > 0
      const stage: PreviewCandidate = { path, status: reused ? 'ready' : 'staging', resourceKey, url: existingLease.url }
      setCandidate((current) => {
        if ((current.status === 'ready' || (current.status === 'staging' && !reused))
          && current.resourceKey === resourceKey && current.url === existingLease.url) return current
        return stage
      })
      return
    }
    // A 422 describes the source itself. Reopening its Inspector should
    // reuse the grid's terminal result until the next source refresh.
    const failure = thumbnailObjectUrlCache.peekFailure(path)
    if (failure) {
      setCandidate({ path, status: 'error', resourceKey, message: mediaErrorSummary(failure), retry: null })
      return
    }
    const request = new AbortController()
    setCandidate({ path, status: 'pending', resourceKey })

    void api.getThumb(path, request.signal).then((blob) => {
      if (request.signal.aborted) return
      const lease = thumbnailObjectUrlCache.acquire(path, blob)
      leasesRef.current.set(resourceKey, lease)
      setCandidate({ path, status: 'staging', resourceKey, url: lease.url })
    }).catch((error) => {
      if (request.signal.aborted) return
      const mediaError = mediaErrorFromUnknown(error, 'Preview failed to load.')
      thumbnailObjectUrlCache.recordFailure(path, mediaError)
      setCandidate({
        path,
        status: 'error',
        resourceKey,
        message: mediaErrorSummary(mediaError),
        retry: mediaError.retryable ? retry : null,
      })
    })
    return () => request.abort()
  }, [enabled, path, resourceKey, retry, retryToken, previewRef])

  useEffect(() => () => {
    for (const lease of leasesRef.current.values()) lease.release()
    leasesRef.current.clear()
  }, [])

  const candidateMatchesTarget = candidate.status !== 'idle'
    && candidate.path === path
    && candidate.resourceKey === resourceKey
  const recover = candidateMatchesTarget && candidate.status === 'error' ? candidate.retry : null
  useEffect(() => {
    if (enabled && path && recover) return thumbCache.onAvailable(path, recover)
  }, [recover, enabled, path])

  const projectedCandidate: PreviewCandidate = !path || !resourceKey
    ? { path: null, status: 'idle' }
    : !enabled
      ? { path, status: 'pending', resourceKey }
      : candidateMatchesTarget
        ? candidate
        : { path, status: 'pending', resourceKey }
  const stage = candidateMatchesTarget && (candidate.status === 'staging' || candidate.status === 'ready')
    ? candidate
    : null
  return { candidate: projectedCandidate, stage, decodeStage, failStage }
}

export function useInspectorPresentation({
  path,
  selectedPaths,
  comparePaths,
  items,
  similarityScore,
  scopeKey,
  resetKey,
  repeatFrom,
  waitForGallery,
  onPendingRefreshChange,
  visible,
  autoloadMetadata,
  presentedViewer,
  onViewerStatus,
}: UseInspectorPresentationParams): UseInspectorPresentationResult {
  const multi = selectedPaths.length > 1
  const fallbackItem = items.find((item) => item.path === path) ?? null
  const [stored, setStored] = useState<StoredInspectorPresentation | null>(null)
  const storedForScope = stored?.scopeKey === scopeKey ? stored : null
  const retained = storedForScope?.snapshot
  const requestedIdentity = path
    ? inspectorIdentity(resetKey, path, selectedPaths, comparePaths)
    : null
  // Follow each step while the Inspector keeps up. Once auto-repeat
  // overtakes a read, skip intermediate targets until the key is released.
  const deferred = repeatFrom && repeatFrom !== retained?.path && !multi
    && (!retained || retained.resetKey === resetKey)
  const enabled = visible && !deferred
  // The first path can stay selected in a group. Release its single-image
  // query so a failed read cannot keep retrying during bulk edits.
  const sidecarQuery = useSidecar(multi ? '' : path ?? '', enabled, resetKey, fallbackItem)
  const itemDetailQuery = useItemDetail(path ?? '', enabled, resetKey)
  const metadataTarget = useInspectorSingleMetadata({
    path,
    autoloadMetadata: autoloadMetadata && enabled && !multi,
    scopeKey: resetKey,
  })
  const previewRef = useRef<HTMLImageElement>(null)
  const previewResource = useDecodedInspectorPreview(
    path,
    enabled && !multi,
    retained?.preview.status === 'ready' ? previewKey(retained.resetKey, retained.path) : null,
    resetKey,
    previewRef,
  )
  const previewTarget = previewResource.candidate
  const previewUrl = previewTarget.status === 'ready' ? previewTarget.url : null
  const previewMessage = previewTarget.status === 'error' ? previewTarget.message : null
  const previewRetry = previewTarget.status === 'error' ? previewTarget.retry : null
  const targetPreviewDependency = useMemo<InspectorDependency<InspectorPreviewPresentation>>(() => {
    if (multi) return { status: 'ready', value: { status: 'idle' } }
    if (previewTarget.status === 'ready' && previewUrl) {
      return { status: 'ready', value: { status: 'ready', url: previewUrl } }
    }
    if (previewTarget.status === 'error' && previewMessage) {
      return {
        status: 'error',
        message: previewMessage,
        fallback: { status: 'error', message: previewMessage, retry: previewRetry },
      }
    }
    return { status: 'pending' }
  }, [multi, previewMessage, previewRetry, previewTarget.status, previewUrl])

  const candidate = useMemo(() => {
    const itemDependency: InspectorDependency<BrowseItemPayload | null> = !visible
      ? { status: 'pending' }
      : itemDetailQuery.isError
        ? {
          status: 'error',
          message: errorMessage(itemDetailQuery.error, 'Item details failed to load.'),
          fallback: fallbackItem,
        }
        : itemDetailQuery.data?.path === path
          ? { status: 'ready', value: itemDetailQuery.data }
          : { status: 'pending' }
    const sidecarDependency: InspectorDependency<Sidecar | null> = multi
      ? { status: 'ready', value: null }
      : !visible
        ? { status: 'pending' }
        : sidecarQuery.isError
          ? {
            status: 'error',
            message: errorMessage(sidecarQuery.error, 'Notes and tags failed to load.'),
            fallback: null,
          }
          : sidecarQuery.data
            ? { status: 'ready', value: sidecarQuery.data }
            : { status: 'pending' }
    const metadataValue: InspectorMetadataPresentation = {
      raw: metadataTarget.metaRaw,
      error: metadataTarget.metaError,
      state: metadataTarget.metaState,
      showPilInfo: metadataTarget.showPilInfo,
    }
    let metadataDependency: InspectorDependency<InspectorMetadataPresentation>
    if (multi || (!autoloadMetadata && metadataTarget.metaState !== 'loading')) {
      metadataDependency = { status: 'ready', value: metadataValue }
    } else if (!visible || metadataTarget.metaState === 'loading' || metadataTarget.metaState === 'idle') {
      metadataDependency = { status: 'pending' }
    } else if (metadataTarget.metaState === 'error') {
      metadataDependency = {
        status: 'error',
        message: metadataTarget.metaError ?? 'Metadata failed to load.',
        fallback: metadataValue,
      }
    } else {
      metadataDependency = { status: 'ready', value: metadataValue }
    }

    return buildInspectorTargetCandidate({
      resetKey,
      identity: requestedIdentity,
      path,
      selectedPaths,
      comparePaths,
      items,
      similarityScore,
      item: itemDependency,
      sidecar: sidecarDependency,
      metadata: metadataDependency,
      preview: targetPreviewDependency,
    })
  }, [
    autoloadMetadata,
    comparePaths,
    fallbackItem,
    itemDetailQuery.data,
    itemDetailQuery.error,
    itemDetailQuery.isError,
    items,
    metadataTarget.metaError,
    metadataTarget.metaRaw,
    metadataTarget.metaState,
    metadataTarget.showPilInfo,
    multi,
    path,
    requestedIdentity,
    resetKey,
    selectedPaths,
    sidecarQuery.data,
    sidecarQuery.error,
    sidecarQuery.isError,
    similarityScore,
    targetPreviewDependency,
    visible,
  ])
  // The gallery or viewer can advance while this panel is hidden. A
  // sibling folder refresh leaves this path's thumbnail lease intact.
  const viewerOpen = visible && presentedViewer !== undefined
  const unchangedPreview = retained?.preview.status === 'ready'
    && thumbnailObjectUrlCache.peekUrl(retained.path) === retained.preview.url
  const matchesDisplayed = viewerOpen && presentedViewer
    ? retained?.identity === presentedViewer
      || (presentedViewer === requestedIdentity && retained?.path === path && unchangedPreview)
    : waitForGallery || retained?.selectedPaths.length !== 1 || retained.resetKey === resetKey || unchangedPreview
  const compatible = !visible || matchesDisplayed ? storedForScope : null
  const next = selectInspectorPresentation(compatible, candidate, resetKey, scopeKey)

  // A first opening has no old photo to coordinate. Otherwise stage the
  // next Inspector and original in parallel, including on a double-click
  // that has already changed the gallery selection.
  const waitForViewer = viewerOpen && (presentedViewer
    ? presentedViewer !== requestedIdentity
    : Boolean(retained && retained.identity !== requestedIdentity))

  // Only outstanding reads or decoding can hold a same-path gallery refresh.
  // Waiting for the gallery or Viewer itself must never hold either one.
  const pendingRefreshPath = visible && !multi && retained?.selectedPaths.length === 1
    && retained.path === path && retained.resetKey !== resetKey && candidate.status === 'pending'
    ? path : null
  useLayoutEffect(() => {
    if (!pendingRefreshPath || !onPendingRefreshChange) return
    onPendingRefreshChange({ resetKey, path: pendingRefreshPath })
    return () => onPendingRefreshChange(null)
  }, [onPendingRefreshChange, pendingRefreshPath, resetKey])

  const waiting = waitForViewer || waitForGallery
  const presentation = waiting ? compatible?.snapshot ?? null : next
  // A cold Inspector can let the original appear before it has a heading.
  // Keep the viewer's own filename until the panel actually presents one.
  const readyFor = viewerOpen && (!next || next.identity === requestedIdentity) ? requestedIdentity : null
  const hasFilename = viewerOpen && presentation?.selectedPaths.length === 1
  useLayoutEffect(() => {
    if (!viewerOpen || !onViewerStatus) return
    onViewerStatus({ readyFor, hasFilename })
    return () => onViewerStatus(undefined)
  }, [onViewerStatus, viewerOpen, readyFor, hasFilename])
  const transitioning = waiting || inspectorPresentationIsTransitioning(candidate, presentation)
  const sidecarRetrying = !!presentation?.sidecarError && sidecarQuery.isFetching
  const metadataPending = !multi && metadataTarget.metaState === 'loading'
  // The preview and item fields can outlast metadata. Keep one delay for
  // the whole transition, including when a previous photo is still visible.
  // The gallery reports its own pending and failed navigation.
  const showLoadingCopy = useMetadataLoadingCopy(
    enabled && (metadataPending || (transitioning && !waitForGallery)) ? requestedIdentity : null,
  )

  // A prefetched photo can settle immediately before another keypress.
  // Save its snapshot in the same render so that navigation always keeps
  // the displayed photo. A hard boundary drops the old lease and snapshot.
  const settled = candidate.status === 'idle'
    ? null
    : candidate.status === 'ready' && !waiting ? candidate.snapshot : retained ?? null
  if (settled !== (stored?.snapshot ?? null)) {
    setStored(settled ? { scopeKey, snapshot: settled } : null)
  }

  return useMemo(() => ({
    presentation,
    requestedIdentity,
    transitioning,
    sidecarRetrying,
    previewRetrying: presentation?.preview.status === 'error'
      && presentation.identity === requestedIdentity && previewTarget.status !== 'error',
    metadataPending,
    showLoadingCopy,
    previewRef,
    previewStage: previewResource.stage,
    decodeTargetPreview: previewResource.decodeStage,
    failTargetPreview: previewResource.failStage,
    setTargetShowPilInfo: metadataTarget.setShowPilInfo,
    fetchTargetMetadata: metadataTarget.fetchMetadata,
  }), [
    metadataTarget.fetchMetadata,
    metadataPending,
    metadataTarget.setShowPilInfo,
    showLoadingCopy,
    presentation,
    previewResource.decodeStage,
    previewResource.failStage,
    previewResource.stage,
    previewTarget,
    requestedIdentity,
    sidecarRetrying,
    transitioning,
  ])
}
