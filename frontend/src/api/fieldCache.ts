import { replaceEqualDeep } from '@tanstack/react-query'
import type { BrowseQueryPage, DerivedMetricStatusPayload, FieldCapabilitiesPayload } from '../lib/types'

type FieldData = {
  metrics?: object
  categoricals?: object | null
  metric_labels?: object | null
  table_fields?: object | null
  field_capabilities?: FieldCapabilitiesPayload | null
  derived_metric_status?: DerivedMetricStatusPayload | null
  pages?: BrowseQueryPage[]
}

function needsLiteralKeys(fields?: object | null) {
  return !!fields && (Object.prototype.hasOwnProperty.call(fields, '__proto__')
    || Object.prototype.hasOwnProperty.call(fields, 'constructor'))
}

function hasLiteralFields(data: FieldData): boolean {
  // Gallery pages have already handed their rows to the entity store.
  if (data.pages) return data.pages.some(hasLiteralFields)
  return needsLiteralKeys(data.metrics) || needsLiteralKeys(data.categoricals)
    || needsLiteralKeys(data.metric_labels) || needsLiteralKeys(data.table_fields)
    || needsLiteralKeys(data.field_capabilities?.metrics) || needsLiteralKeys(data.field_capabilities?.categoricals)
    || needsLiteralKeys(data.derived_metric_status?.z_stats)
}

// TanStack's default sharing copies changed dictionaries into {} by assignment.
// That loses an own __proto__ column and can mistake a column for a constructor.
// Check just the field maps, keeping normal sharing for ordinary responses.
export function shareFieldData(previous: unknown, next: unknown): unknown {
  if (!previous || !next || previous === next) return next
  if (hasLiteralFields(previous as FieldData) || hasLiteralFields(next as FieldData)) return next
  return replaceEqualDeep(previous, next)
}
