import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { downloadBlob } from '../../../lib/download'
import { FetchError } from '../../../lib/fetcher'
import type { ExportComparisonOutputFormat } from '../../../lib/types'
import { api } from '../../../api/client'
import {
  type ExportComparisonPayloadResult,
  DEFAULT_EXPORT_COMPARISON_EMBED_METADATA,
  EXPORT_COMPARISON_MIN_SELECTIONS_MESSAGE,
  buildComparisonExportFilename,
  buildExportComparisonPayload,
} from '../compareExportBoundary'
import {
  readInspectorStoredBool,
  writeInspectorStoredBool,
} from './inspectorStorage'

function useExportPreference(setting: string, fallback: boolean) {
  const key = `lenslet.inspector.export.${setting}`
  const [value, setValue] = useState(() => readInspectorStoredBool(key, fallback))
  const update = useCallback((checked: boolean) => {
    setValue(checked)
    writeInspectorStoredBool(key, checked)
  }, [key])
  return [value, update] as const
}

type UseInspectorCompareExportParams = {
  selectedPaths: string[]
  gallerySelection: string[] | null
  scopeKey: string
  presentationPending: boolean
  onActionStart?: () => void
}

export type ComparisonExportFailure = {
  message: string
  field?: 'labels' | 'metadata'
}

type UseInspectorCompareExportResult = {
  compareExportLabelsText: string
  compareExportEmbedMetadata: boolean
  compareExportReverseOrder: boolean
  compareExportHighQualityGif: boolean
  compareExportMode: 'png' | 'gif' | null
  compareExportError: ComparisonExportFailure | null
  compareExportBusy: boolean
  handleCompareExportLabelsTextChange: (value: string) => void
  handleCompareExportEmbedMetadataChange: (checked: boolean) => void
  handleCompareExportReverseOrderChange: (checked: boolean) => void
  handleCompareExportHighQualityGifChange: (checked: boolean) => void
  runComparisonExport: (outputFormat: ExportComparisonOutputFormat) => Promise<void>
}

type BuildInspectorComparisonExportPayloadArgs = {
  selectedPaths: string[]
  labelsText: string
  embedMetadata: boolean
  reverseOrder: boolean
  outputFormat: ExportComparisonOutputFormat
  highQualityGif: boolean
}

export function buildInspectorComparisonExportPayload({
  selectedPaths,
  labelsText,
  embedMetadata,
  reverseOrder,
  outputFormat,
  highQualityGif,
}: BuildInspectorComparisonExportPayloadArgs): ExportComparisonPayloadResult {
  return buildExportComparisonPayload({
    paths: selectedPaths,
    labelsText,
    embedMetadata,
    reverseOrder,
    outputFormat,
    highQualityGif,
  })
}

export function labelsForOrderedPaths(paths: string[], text: string, next: string[]): string {
  if (!text || next.length < 2) return ''
  if (paths.length === next.length && paths.every((path, i) => path === next[i])) return text
  const lines = text.split('\n')
  const byPath = new Map(paths.map((path, index) => [path, lines[index] ?? '']))
  return next.map((path) => byPath.get(path) ?? '').join('\n').replace(/\n+$/, '')
}

type ExportLabels = { paths: string[]; text: string }
type ExportLabelState = {
  scopeKey: string
  draft?: ExportLabels
  presented?: ExportLabels
}

// A viewer temporarily owns the Inspector, but does not change the gallery
// draft. A real deselection retires its labels even when the panel is hidden.
export function reconcileExportLabels(
  previous: ExportLabelState,
  scopeKey: string,
  gallerySelection: string[] | null,
  presentationPending: boolean,
): ExportLabelState {
  if (previous.scopeKey !== scopeKey) return { scopeKey }
  let { draft } = previous
  if (draft && gallerySelection) {
    const selected = new Set(gallerySelection)
    if (draft.paths.some((path) => !selected.has(path))) {
      const text = labelsForOrderedPaths(draft.paths, draft.text, gallerySelection)
      draft = text ? { paths: gallerySelection, text } : undefined
    }
  }
  const presented = presentationPending ? previous.presented : draft
  if (draft === previous.draft && presented === previous.presented) return previous
  return { scopeKey, draft, presented }
}

// Server details can include storage paths and signed source URLs.
export function comparisonExportError(error: unknown): ComparisonExportFailure {
  if (error instanceof FetchError) {
    if (error.imageColumnChanged) return { message: `${error.message} Select the images again.` }
    const code = (error.body as { error?: string } | null)?.error
    if (code === 'metadata_too_large') return { field: 'metadata', message: 'Turn off Embed metadata and try again.' }
    if (code === 'export_too_large') return { message: 'Try fewer or smaller images.' }
    if (code === 'unsupported_source_format') return { message: 'Choose JPEG, PNG or WebP images.' }
    if (code === 'invalid_labels') return { field: 'labels', message: 'Check the labels and try again.' }
    if (code === 'invalid_path' || error.status === 404) return { message: 'A selected image is no longer available.' }
    if (error.status === 401 || error.status === 403) return { message: 'You don’t have permission to export these images.' }
  }
  if (error instanceof TypeError) return { message: 'Check your connection and try again.' }
  return { message: 'Couldn’t export the images. Try again.' }
}

export function useInspectorCompareExport({
  selectedPaths,
  gallerySelection,
  scopeKey,
  presentationPending,
  onActionStart,
}: UseInspectorCompareExportParams): UseInspectorCompareExportResult {
  const [stored, setLabels] = useState<ExportLabelState>({ scopeKey })
  const labels = reconcileExportLabels(stored, scopeKey, gallerySelection, presentationPending)
  if (labels !== stored) setLabels(labels)
  const compareExportLabelsText = labels.presented
    ? labelsForOrderedPaths(labels.presented.paths, labels.presented.text, selectedPaths)
    : ''
  const [compareExportEmbedMetadata, setCompareExportEmbedMetadata] = useExportPreference(
    'embedMetadata', DEFAULT_EXPORT_COMPARISON_EMBED_METADATA,
  )
  const [compareExportReverseOrder, handleCompareExportReverseOrderChange] = useExportPreference('reverseOrder', false)
  const [compareExportHighQualityGif, handleCompareExportHighQualityGifChange] = useExportPreference('highQualityGif', false)
  const [compareExportMode, setCompareExportMode] = useState<'png' | 'gif' | null>(null)
  const [compareExportError, setCompareExportError] = useState<ComparisonExportFailure | null>(null)
  const compareExportBusy = compareExportMode !== null
  const request = useRef<AbortController | null>(null)
  const selectionKey = JSON.stringify(selectedPaths)

  useLayoutEffect(() => {
    setCompareExportError(null)
    setCompareExportMode(null)
    return () => {
      request.current?.abort()
      request.current = null
    }
  }, [scopeKey, selectionKey])

  const handleCompareExportLabelsTextChange = useCallback((value: string) => {
    const draft = value ? { paths: selectedPaths, text: value } : undefined
    setLabels({ scopeKey, draft, presented: draft })
    setCompareExportError((error) => error?.field === 'labels' ? null : error)
  }, [scopeKey, selectedPaths])

  const handleCompareExportEmbedMetadataChange = useCallback((checked: boolean) => {
    setCompareExportEmbedMetadata(checked)
    setCompareExportError((error) => error?.field === 'metadata' ? null : error)
  }, [setCompareExportEmbedMetadata])

  const runComparisonExport = useCallback(
    async (outputFormat: ExportComparisonOutputFormat) => {
      if (request.current) return
      onActionStart?.()

      if (selectedPaths.length < 2) {
        setCompareExportError({ message: EXPORT_COMPARISON_MIN_SELECTIONS_MESSAGE })
        return
      }

      const reverseOrder = compareExportReverseOrder
      const highQualityGif = outputFormat === 'gif' && compareExportHighQualityGif
      const payloadResult = buildInspectorComparisonExportPayload({
        selectedPaths,
        labelsText: compareExportLabelsText,
        embedMetadata: compareExportEmbedMetadata,
        reverseOrder,
        outputFormat,
        highQualityGif,
      })
      if (!payloadResult.ok) {
        setCompareExportError({ field: 'labels', message: payloadResult.message })
        return
      }

      const controller = new AbortController()
      request.current = controller
      const { signal } = controller
      setCompareExportMode(outputFormat)
      setCompareExportError(null)
      try {
        const blob = await api.exportComparison(payloadResult.payload, { signal })
        if (!signal.aborted) downloadBlob(blob, buildComparisonExportFilename(reverseOrder, outputFormat))
      } catch (err) {
        if (!signal.aborted) setCompareExportError(comparisonExportError(err))
      } finally {
        if (request.current === controller) {
          request.current = null
          setCompareExportMode(null)
        }
      }
    },
    [
      compareExportEmbedMetadata,
      compareExportHighQualityGif,
      compareExportLabelsText,
      compareExportReverseOrder,
      onActionStart,
      selectedPaths,
    ],
  )

  return {
    compareExportLabelsText,
    compareExportEmbedMetadata,
    compareExportReverseOrder,
    compareExportHighQualityGif,
    compareExportMode,
    compareExportError,
    compareExportBusy,
    handleCompareExportLabelsTextChange,
    handleCompareExportEmbedMetadataChange,
    handleCompareExportReverseOrderChange,
    handleCompareExportHighQualityGifChange,
    runComparisonExport,
  }
}
