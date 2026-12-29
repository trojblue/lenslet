import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  INSPECTOR_WIDGET_DEFAULT_ORDER,
  INSPECTOR_WIDGET_EDIT_ORDER,
  parseStoredInspectorWidgetOrder,
  reorderInspectorWidgetOrder,
  type InspectorWidgetId,
} from '../model/inspectorWidgetOrder'
import {
  parseQuickViewCustomPathsInput,
  parseStoredQuickViewCustomPaths,
} from '../model/quickViewFields'
import {
  readInspectorStoredBool,
  readInspectorStoredValue,
  writeInspectorStoredBool,
  writeInspectorStoredJson,
} from './inspectorStorage'

export type InspectorSectionKey = keyof typeof DEFAULT_SECTION_STATE

type UseInspectorUiStateParams = {
  canWrite: boolean
  feedbackContextKey: string | null
  metadataCompareAvailable: boolean
  autoloadMetadataCompare: boolean
}

const INSPECTOR_SECTION_STORAGE_KEY = 'lenslet.inspector.sections'
const INSPECTOR_SECTION_ORDER_STORAGE_KEY = 'lenslet.inspector.sectionOrder.v2'
const INSPECTOR_METRICS_EXPANDED_KEY = 'lenslet.inspector.metricsExpanded'
const INSPECTOR_QUICK_VIEW_PATHS_STORAGE_KEY = 'lenslet.inspector.quickView.paths.v1'
const DEFAULT_SECTION_STATE = {
  quickView: true,
  overview: true,
  compare: true,
  metadata: true,
  basics: true,
  notes: true,
}

function readStoredSectionOrder(): InspectorWidgetId[] | null {
  return readInspectorStoredValue<InspectorWidgetId[] | null>(
    INSPECTOR_SECTION_ORDER_STORAGE_KEY,
    (raw) => {
      if (raw === null) return { value: null }
      const parsed = parseStoredInspectorWidgetOrder(raw)
      return {
        value: parsed.order,
        rewriteValue: parsed.shouldRewrite ? JSON.stringify(parsed.order) : undefined,
      }
    },
    null,
  )
}

function readStoredQuickViewPaths(): string[] {
  return readInspectorStoredValue(
    INSPECTOR_QUICK_VIEW_PATHS_STORAGE_KEY,
    (raw) => {
      const stored = parseStoredQuickViewCustomPaths(raw)
      return {
        value: stored.paths,
        rewriteValue: stored.shouldRewrite ? JSON.stringify(stored.paths) : undefined,
      }
    },
    [],
  )
}

function readStoredOpenSections(): Record<InspectorSectionKey, boolean> {
  return readInspectorStoredValue(INSPECTOR_SECTION_STORAGE_KEY, raw => {
    const parsed = raw ? JSON.parse(raw) as Record<string, unknown> : null
    const value = { ...DEFAULT_SECTION_STATE }
    if (parsed && typeof parsed === 'object') {
      for (const key of Object.keys(value) as InspectorSectionKey[]) {
        if (typeof parsed[key] === 'boolean') value[key] = parsed[key]
      }
    }
    return { value }
  }, DEFAULT_SECTION_STATE)
}

export function toggleInspectorSectionState(
  sections: Record<InspectorSectionKey, boolean>,
  key: InspectorSectionKey,
): Record<InspectorSectionKey, boolean> {
  return { ...sections, [key]: !sections[key] }
}

export function resolveMetadataComparison({
  available, autoload, requested, expanded,
}: {
  available: boolean
  autoload: boolean
  requested: boolean
  expanded: boolean
}) {
  // Collapsing the disclosure keeps the current selection's metadata and file info.
  const ready = available && (autoload || requested)
  return { ready, open: ready && expanded }
}

// Feedback expires independently in each section. Scope it to the displayed
// image or comparison immediately, even before timers and effects run.
function useCopyFeedback(contextKey: string | null, duration: number) {
  const [feedback, setFeedback] = useState<{ contextKey: string | null; value: string } | null>(null)
  const timer = useRef<number>()
  const mark = useCallback((value = '') => {
    const next = { contextKey, value }
    setFeedback(next)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      setFeedback(current => current === next ? null : current)
      timer.current = undefined
    }, duration)
  }, [contextKey, duration])
  useEffect(() => () => window.clearTimeout(timer.current), [])
  return [feedback?.contextKey === contextKey ? feedback.value : null, mark] as const
}

export function useInspectorUiState({
  canWrite,
  feedbackContextKey,
  metadataCompareAvailable,
  autoloadMetadataCompare,
}: UseInspectorUiStateParams) {
  const [customOrder, setCustomOrder] = useState(readStoredSectionOrder)
  const sectionOrder = customOrder ?? (canWrite ? INSPECTOR_WIDGET_EDIT_ORDER : INSPECTOR_WIDGET_DEFAULT_ORDER)
  const [metadataRequested, setMetadataRequested] = useState(false)
  if (!metadataCompareAvailable && metadataRequested) setMetadataRequested(false)
  const [openSections, setOpenSections] = useState(readStoredOpenSections)
  const comparison = resolveMetadataComparison({
    available: metadataCompareAvailable,
    autoload: autoloadMetadataCompare,
    requested: metadataRequested,
    expanded: openSections.compare,
  })
  const [quickViewCustomPaths, setQuickViewCustomPaths] = useState<string[]>(readStoredQuickViewPaths)
  const [quickViewCustomPathsDraft, setQuickViewCustomPathsDraft] = useState(
    () => quickViewCustomPaths.join('\n'),
  )
  const [quickViewCustomPathsError, setQuickViewCustomPathsError] = useState<string | null>(null)
  const [quickViewCopiedRowId, markQuickViewValueCopied] = useCopyFeedback(feedbackContextKey, 900)
  const [copiedField, markInfoCopied] = useCopyFeedback(feedbackContextKey, 1000)
  const [copiedMetadata, markMetadataCopied] = useCopyFeedback(feedbackContextKey, 1200)
  const [metaValueCopiedPath, markMetadataValueCopied] = useCopyFeedback(feedbackContextKey, 900)
  const [metricsExpanded, setMetricsExpanded] = useState(
    () => readInspectorStoredBool(INSPECTOR_METRICS_EXPANDED_KEY, false),
  )

  const toggles = useMemo(() => {
    const toggle = (key: InspectorSectionKey) => () => {
      setOpenSections(prev => toggleInspectorSectionState(prev, key))
    }
    return {
      quickView: toggle('quickView'),
      overview: toggle('overview'),
      compare: comparison.ready ? toggle('compare') : () => {
        setMetadataRequested(true)
        setOpenSections(prev => ({ ...prev, compare: true }))
      },
      basics: toggle('basics'),
      metadata: toggle('metadata'),
      notes: toggle('notes'),
    }
  }, [comparison.ready])
  const reorderSectionOrder = useCallback((activeId: InspectorWidgetId, overId: InspectorWidgetId) => {
    const next = reorderInspectorWidgetOrder(sectionOrder, activeId, overId)
    setCustomOrder(next)
    writeInspectorStoredJson(INSPECTOR_SECTION_ORDER_STORAGE_KEY, next)
  }, [sectionOrder])

  const toggleMetricsExpanded = useCallback(() => {
    setMetricsExpanded((prev) => !prev)
  }, [])

  const saveQuickViewCustomPaths = useCallback(() => {
    const parsed = parseQuickViewCustomPathsInput(quickViewCustomPathsDraft)
    if (parsed.error) {
      setQuickViewCustomPathsError(parsed.error)
      return
    }
    setQuickViewCustomPathsError(null)
    setQuickViewCustomPaths(parsed.paths)
    setQuickViewCustomPathsDraft(parsed.paths.join('\n'))
  }, [quickViewCustomPathsDraft])

  const handleQuickViewCustomPathsDraftChange = useCallback((value: string) => {
    setQuickViewCustomPathsDraft(value)
    setQuickViewCustomPathsError(null)
  }, [])

  useEffect(() => {
    writeInspectorStoredJson(INSPECTOR_QUICK_VIEW_PATHS_STORAGE_KEY, quickViewCustomPaths)
  }, [quickViewCustomPaths])

  useEffect(() => {
    writeInspectorStoredJson(INSPECTOR_SECTION_STORAGE_KEY, openSections)
  }, [openSections])

  useEffect(() => {
    writeInspectorStoredBool(INSPECTOR_METRICS_EXPANDED_KEY, metricsExpanded)
  }, [metricsExpanded])

  return {
    sectionOrder,
    reorderSectionOrder,
    metadataCompareReady: comparison.ready,
    openSections: { ...openSections, compare: comparison.open },
    toggles,
    quickViewCustomPaths,
    quickViewCustomPathsDraft,
    quickViewCustomPathsError,
    setQuickViewCustomPathsDraft: handleQuickViewCustomPathsDraftChange,
    saveQuickViewCustomPaths,
    quickViewCopiedRowId,
    markQuickViewValueCopied,
    metricsExpanded,
    toggleMetricsExpanded,
    copiedField,
    markInfoCopied,
    metaCopied: copiedMetadata !== null,
    markMetadataCopied,
    metaValueCopiedPath,
    markMetadataValueCopied,
  }
}
