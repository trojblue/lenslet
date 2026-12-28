import { useCallback, useEffect, useRef, useState } from 'react'
import type { MutableRefObject } from 'react'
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

export type InspectorSectionKey = 'quickView' | 'overview' | 'compare' | 'basics' | 'metadata' | 'notes'

type UseInspectorUiStateParams = {
  path: string | null
  canWrite: boolean
  feedbackContextKey?: string | null
  metadataCompareAvailable: boolean
  autoloadMetadataCompare: boolean
}

type UseInspectorUiStateResult = {
  sectionOrder: readonly InspectorWidgetId[]
  reorderSectionOrder: (activeId: InspectorWidgetId, overId: InspectorWidgetId) => void
  metadataCompareReady: boolean
  openSections: Record<InspectorSectionKey, boolean>
  toggleQuickViewSection: () => void
  toggleOverviewSection: () => void
  toggleCompareSection: () => void
  toggleBasicsSection: () => void
  toggleMetadataSection: () => void
  toggleNotesSection: () => void
  quickViewCustomPaths: string[]
  quickViewCustomPathsDraft: string
  quickViewCustomPathsError: string | null
  setQuickViewCustomPathsDraft: (value: string) => void
  saveQuickViewCustomPaths: () => void
  quickViewCopiedRowId: string | null
  markQuickViewValueCopied: (rowId: string) => void
  metricsExpanded: boolean
  toggleMetricsExpanded: () => void
  copiedField: string | null
  markInfoCopied: (key: string) => void
  metaCopied: boolean
  markMetadataCopied: () => void
  metaValueCopiedPath: string | null
  markMetadataValueCopied: (path: string) => void
}

const INSPECTOR_SECTION_KEYS: InspectorSectionKey[] = [
  'quickView',
  'overview',
  'compare',
  'basics',
  'metadata',
  'notes',
]
const INSPECTOR_SECTION_STORAGE_KEY = 'lenslet.inspector.sections'
const INSPECTOR_SECTION_ORDER_STORAGE_KEY = 'lenslet.inspector.sectionOrder.v2'
const INSPECTOR_METRICS_EXPANDED_KEY = 'lenslet.inspector.metricsExpanded'
const INSPECTOR_QUICK_VIEW_PATHS_STORAGE_KEY = 'lenslet.inspector.quickView.paths.v1'
const DEFAULT_SECTION_STATE: Record<InspectorSectionKey, boolean> = {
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
  const stored = readInspectorStoredValue(
    INSPECTOR_SECTION_STORAGE_KEY,
    (raw) => {
      if (!raw) return { value: {} as Partial<Record<InspectorSectionKey, boolean>> }
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (!parsed || typeof parsed !== 'object') {
        return { value: {} as Partial<Record<InspectorSectionKey, boolean>> }
      }
      const next: Partial<Record<InspectorSectionKey, boolean>> = {}
      for (const key of INSPECTOR_SECTION_KEYS) {
        if (typeof parsed[key] === 'boolean') next[key] = parsed[key]
      }
      return { value: next }
    },
    {},
  )
  return { ...DEFAULT_SECTION_STATE, ...stored }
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

function clearTimer(timerRef: MutableRefObject<number | null>): void {
  if (timerRef.current === null) return
  window.clearTimeout(timerRef.current)
  timerRef.current = null
}

export function useInspectorUiState({
  path,
  canWrite,
  feedbackContextKey = path,
  metadataCompareAvailable,
  autoloadMetadataCompare,
}: UseInspectorUiStateParams): UseInspectorUiStateResult {
  const [customOrder, setCustomOrder] = useState(readStoredSectionOrder)
  const sectionOrder = customOrder ?? (canWrite ? INSPECTOR_WIDGET_EDIT_ORDER : INSPECTOR_WIDGET_DEFAULT_ORDER)
  const [metadataRequested, setMetadataRequested] = useState(false)
  if (!metadataCompareAvailable && metadataRequested) setMetadataRequested(false)
  const [openSections, setOpenSections] = useState<Record<InspectorSectionKey, boolean>>(
    readStoredOpenSections,
  )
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
  const [quickViewCopyFeedback, setQuickViewCopyFeedback] = useState<{
    contextKey: string | null
    value: string
  } | null>(null)
  const [metricsExpanded, setMetricsExpanded] = useState(
    () => readInspectorStoredBool(INSPECTOR_METRICS_EXPANDED_KEY, false),
  )

  const [infoCopyFeedback, setInfoCopyFeedback] = useState<{
    contextKey: string | null
    value: string
  } | null>(null)
  const [metadataCopyFeedback, setMetadataCopyFeedback] = useState<{
    contextKey: string | null
  } | null>(null)
  const [metadataValueCopyFeedback, setMetadataValueCopyFeedback] = useState<{
    contextKey: string | null
    value: string
  } | null>(null)
  const copiedField = infoCopyFeedback?.contextKey === feedbackContextKey
    ? infoCopyFeedback.value
    : null
  const metaCopied = metadataCopyFeedback?.contextKey === feedbackContextKey
  const metaValueCopiedPath = metadataValueCopyFeedback?.contextKey === feedbackContextKey
    ? metadataValueCopyFeedback.value
    : null
  const quickViewCopiedRowId = quickViewCopyFeedback?.contextKey === feedbackContextKey
    ? quickViewCopyFeedback.value
    : null

  const infoCopyTimeoutRef = useRef<number | null>(null)
  const metaCopiedTimeoutRef = useRef<number | null>(null)
  const metaValueCopyTimeoutRef = useRef<number | null>(null)
  const quickViewCopyTimeoutRef = useRef<number | null>(null)

  const toggleSection = useCallback((key: InspectorSectionKey) => {
    setOpenSections((prev) => toggleInspectorSectionState(prev, key))
  }, [])
  const toggleQuickViewSection = useCallback(() => toggleSection('quickView'), [toggleSection])
  const toggleOverviewSection = useCallback(() => toggleSection('overview'), [toggleSection])
  const toggleCompareSection = useCallback(() => {
    if (comparison.ready) return toggleSection('compare')
    setMetadataRequested(true)
    setOpenSections((prev) => ({ ...prev, compare: true }))
  }, [comparison.ready, toggleSection])
  const toggleBasicsSection = useCallback(() => toggleSection('basics'), [toggleSection])
  const toggleMetadataSection = useCallback(() => toggleSection('metadata'), [toggleSection])
  const toggleNotesSection = useCallback(() => toggleSection('notes'), [toggleSection])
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

  const handleQuickViewCustomPathsDraftChange = useCallback(
    (value: string) => {
      setQuickViewCustomPathsDraft(value)
      if (quickViewCustomPathsError !== null) {
        setQuickViewCustomPathsError(null)
      }
    },
    [quickViewCustomPathsError],
  )

  const markInfoCopied = useCallback((key: string) => {
    const feedback = { contextKey: feedbackContextKey, value: key }
    setInfoCopyFeedback(feedback)
    clearTimer(infoCopyTimeoutRef)
    infoCopyTimeoutRef.current = window.setTimeout(() => {
      setInfoCopyFeedback((current) => (current === feedback ? null : current))
      infoCopyTimeoutRef.current = null
    }, 1000)
  }, [feedbackContextKey])

  const markMetadataCopied = useCallback(() => {
    const feedback = { contextKey: feedbackContextKey }
    setMetadataCopyFeedback(feedback)
    clearTimer(metaCopiedTimeoutRef)
    metaCopiedTimeoutRef.current = window.setTimeout(() => {
      setMetadataCopyFeedback((current) => (current === feedback ? null : current))
      metaCopiedTimeoutRef.current = null
    }, 1200)
  }, [feedbackContextKey])

  const markMetadataValueCopied = useCallback((pathLabel: string) => {
    const feedback = { contextKey: feedbackContextKey, value: pathLabel }
    setMetadataValueCopyFeedback(feedback)
    clearTimer(metaValueCopyTimeoutRef)
    metaValueCopyTimeoutRef.current = window.setTimeout(() => {
      setMetadataValueCopyFeedback((current) => (current === feedback ? null : current))
      metaValueCopyTimeoutRef.current = null
    }, 900)
  }, [feedbackContextKey])

  const markQuickViewValueCopied = useCallback((rowId: string) => {
    const feedback = { contextKey: feedbackContextKey, value: rowId }
    setQuickViewCopyFeedback(feedback)
    clearTimer(quickViewCopyTimeoutRef)
    quickViewCopyTimeoutRef.current = window.setTimeout(() => {
      setQuickViewCopyFeedback((current) => (current === feedback ? null : current))
      quickViewCopyTimeoutRef.current = null
    }, 900)
  }, [feedbackContextKey])

  useEffect(() => {
    writeInspectorStoredJson(INSPECTOR_QUICK_VIEW_PATHS_STORAGE_KEY, quickViewCustomPaths)
  }, [quickViewCustomPaths])

  useEffect(() => {
    writeInspectorStoredJson(INSPECTOR_SECTION_STORAGE_KEY, openSections)
  }, [openSections])

  useEffect(() => {
    writeInspectorStoredBool(INSPECTOR_METRICS_EXPANDED_KEY, metricsExpanded)
  }, [metricsExpanded])

  useEffect(
    () => () => {
      clearTimer(infoCopyTimeoutRef)
      clearTimer(metaCopiedTimeoutRef)
      clearTimer(metaValueCopyTimeoutRef)
      clearTimer(quickViewCopyTimeoutRef)
    },
    [],
  )

  return {
    sectionOrder,
    reorderSectionOrder,
    metadataCompareReady: comparison.ready,
    openSections: { ...openSections, compare: comparison.open },
    toggleQuickViewSection,
    toggleOverviewSection,
    toggleCompareSection,
    toggleBasicsSection,
    toggleMetadataSection,
    toggleNotesSection,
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
    metaCopied,
    markMetadataCopied,
    metaValueCopiedPath,
    markMetadataValueCopied,
  }
}
