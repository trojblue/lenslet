export const INSPECTOR_WIDGET_DEFAULT_ORDER = [
  'quickView',
  'overview',
  'compareMetadata',
  'metadata',
  'basics',
  'notes',
] as const

export type InspectorWidgetId = (typeof INSPECTOR_WIDGET_DEFAULT_ORDER)[number]

// Keep annotation controls in reach even when an image has many table columns.
export const INSPECTOR_WIDGET_EDIT_ORDER: readonly InspectorWidgetId[] = [
  'quickView', 'overview', 'notes', 'basics', 'compareMetadata', 'metadata',
]

const INSPECTOR_WIDGET_ID_SET: ReadonlySet<string> = new Set(INSPECTOR_WIDGET_DEFAULT_ORDER)

export type InspectorWidgetOrderParseResult = {
  order: InspectorWidgetId[]
  shouldRewrite: boolean
}

export function isInspectorWidgetId(value: string): value is InspectorWidgetId {
  return INSPECTOR_WIDGET_ID_SET.has(value)
}

export function sanitizeInspectorWidgetOrder(rawOrder: readonly string[] | null | undefined): InspectorWidgetId[] {
  const ordered = new Set(rawOrder?.filter(isInspectorWidgetId))
  for (const id of INSPECTOR_WIDGET_DEFAULT_ORDER) ordered.add(id)
  return [...ordered]
}

export function parseStoredInspectorWidgetOrder(raw: string | null): InspectorWidgetOrderParseResult {
  let parsed: unknown
  try {
    parsed = raw === null ? null : JSON.parse(raw)
  } catch {
    parsed = null
  }
  const stored = Array.isArray(parsed) ? parsed : []
  const order = sanitizeInspectorWidgetOrder(stored)
  const changed = stored.length !== order.length || stored.some((id, index) => order[index] !== id)
  return { order, shouldRewrite: raw !== null && changed }
}

export function reorderInspectorWidgetOrder(
  order: readonly InspectorWidgetId[],
  activeId: InspectorWidgetId,
  overId: InspectorWidgetId,
): InspectorWidgetId[] {
  const next = sanitizeInspectorWidgetOrder(order)
  if (activeId === overId) return next

  const activeIdx = next.indexOf(activeId)
  const overIdx = next.indexOf(overId)
  if (activeIdx < 0 || overIdx < 0) return next

  const [moved] = next.splice(activeIdx, 1)
  next.splice(overIdx, 0, moved)
  return next
}
