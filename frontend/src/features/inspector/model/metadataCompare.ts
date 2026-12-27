export const metadataNameOrder = new Intl.Collator(undefined, { numeric: true })

export interface CompareMetadataColumn {
  path: string
  label: string
}

// Retain the shortest directory suffix that identifies a repeated filename.
export function compareImageLabel(path: string, paths: readonly string[]): string {
  const parts = path.split(/[/\\]/).filter(Boolean)
  const others = paths.filter((candidate) => candidate !== path).map((candidate) => `/${candidate.replaceAll('\\', '/')}`)
  let label = parts.pop() || path
  while (parts.length && others.some((other) => other.endsWith(`/${label}`))) {
    label = `${parts.pop()}/${label}`
  }
  return label
}

export interface CompareMetadataMatrixRow {
  key: string
  values: (CompareMetadataValue | null)[]
  missingCount: number
}

export interface CompareMetadataValue {
  text: string
  copyText: string
}

export interface CompareMetadataMatrixSummary {
  differingRows: number
  missingValues: number
  totalRows: number
}

export interface CompareMetadataMatrixResult {
  columns: CompareMetadataColumn[]
  rows: CompareMetadataMatrixRow[]
  summary: CompareMetadataMatrixSummary
}

export interface CompareMetadataMatrixInput {
  path: string
  label: string
  meta: Record<string, unknown> | null
}

export interface CompareMetadataNormalizedMatrixInput {
  path: string
  label: string
  normalizedMeta: unknown | null
}

export interface BuildCompareMetadataMatrixOptions {
  includePilInfo: boolean
  maxDepth: number
  maxArray: number
}

export type MetadataPathSegment = string | number

export interface JsonRenderNullNode {
  kind: 'null'
  text: 'null'
}

export interface JsonRenderUndefinedNode {
  kind: 'undefined'
  text: 'undefined'
}

export interface JsonRenderStringNode {
  kind: 'string'
  text: string
}

export interface JsonRenderNumberNode {
  kind: 'number'
  text: string
}

export interface JsonRenderBooleanNode {
  kind: 'boolean'
  text: 'true' | 'false'
}

export interface JsonRenderFallbackNode {
  kind: 'fallback'
  text: string
}

export interface JsonRenderArrayNode {
  kind: 'array'
  items: JsonRenderNode[]
}

export interface JsonRenderObjectEntry {
  key: string
  path: MetadataPathSegment[]
  value: JsonRenderNode
}

export interface JsonRenderObjectNode {
  kind: 'object'
  entries: JsonRenderObjectEntry[]
}

export type JsonRenderNode =
  | JsonRenderNullNode
  | JsonRenderUndefinedNode
  | JsonRenderStringNode
  | JsonRenderNumberNode
  | JsonRenderBooleanNode
  | JsonRenderFallbackNode
  | JsonRenderArrayNode
  | JsonRenderObjectNode

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function appendPath(base: string, key: string | number): string {
  if (typeof key === 'number') {
    return base ? `${base}[${key}]` : `[${key}]`
  }
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) return `${base}[${JSON.stringify(key)}]`
  return base ? `${base}.${key}` : key
}

function toComparableString(value: unknown): string {
  // Large arrays and deep objects stay in one cell. Compare their JSON values
  // independent of object key order, preserving types and escaped delimiters.
  return JSON.stringify(value, (_, child: unknown) => isPlainObject(child)
    ? Object.fromEntries(Object.keys(child).sort().map((key) => [key, child[key]]))
    : child)
}

function comparisonValue(value: unknown, mixedTypes: boolean): CompareMetadataValue | null {
  if (value === undefined) return null
  const copyText = formatCopyValue(value)
  const quoted = typeof value === 'string' && (mixedTypes || !value.trim() || value === '—')
  return { text: quoted ? JSON.stringify(value) : copyText, copyText }
}

function flattenMeta(
  value: unknown,
  basePath: string,
  out: Map<string, unknown>,
  depth: number,
  opts: { maxDepth: number; maxArray: number }
): void {
  const rootKey = basePath || '(root)'

  if (depth >= opts.maxDepth) {
    out.set(rootKey, value)
    return
  }

  if (Array.isArray(value)) {
    if (!value.length) {
      out.set(rootKey, [])
      return
    }
    if (value.length > opts.maxArray) {
      out.set(rootKey, value)
      return
    }
    value.forEach((item, idx) => flattenMeta(item, appendPath(basePath, idx), out, depth + 1, opts))
    return
  }

  if (isPlainObject(value)) {
    const keys = Object.keys(value)
    if (!keys.length) {
      out.set(basePath || '(root)', {})
      return
    }
    for (const key of keys) {
      flattenMeta(value[key], appendPath(basePath, key), out, depth + 1, opts)
    }
    return
  }

  out.set(rootKey, value)
}

// Keep the original record intact for Copy all. The same immutable record
// can be read by Quick View, the JSON viewer and multiple comparisons.
const normalizedRecords = new WeakMap<Record<string, unknown>, unknown>()
const MAX_METADATA_DEPTH = 100

// Try to turn JSON-looking strings (common in PNG text chunks) back into objects.
export function normalizeMetadata(value: unknown, depth = 0): unknown {
  if (depth > MAX_METADATA_DEPTH) throw new Error('Metadata is nested too deeply to display.')
  if (Array.isArray(value)) return value.map((item) => normalizeMetadata(item, depth + 1))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, normalizeMetadata(v, depth + 1)]),
    )
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    const looksJson =
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"'))

    if (looksJson) {
      try {
        const parsed = JSON.parse(trimmed)
        return normalizeMetadata(parsed, depth + 1)
      } catch {
        return value
      }
    }
  }
  return value
}

export function normalizeMetadataRecord(meta: Record<string, unknown> | null): unknown | null {
  if (!meta) return null
  if (!normalizedRecords.has(meta)) normalizedRecords.set(meta, normalizeMetadata(meta))
  return normalizedRecords.get(meta)
}

function containsMetadata(value: unknown): boolean {
  if (value == null || value === '') return false
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

// The server always supplies these format-specific containers, including
// empty Quick View defaults for a PNG with no embedded text.
function isEmptyContainer(key: string, value: unknown): boolean {
  if (key === 'quick_view_defaults' && isPlainObject(value)) {
    return !Object.values(value).some(containsMetadata)
  }
  return ['found_text_chunks', 'quick_fields', 'pil_info', 'exif', 'xmp'].includes(key)
    && !containsMetadata(value)
}

export function buildDisplayMetadataFromNormalized(
  normalizedMeta: unknown | null,
  showPilInfo: boolean,
): unknown | null {
  if (!isPlainObject(normalizedMeta)) return normalizedMeta
  const entries = Object.entries(normalizedMeta).filter(
    ([key, value]) => (showPilInfo || key !== 'pil_info') && !isEmptyContainer(key, value),
  )
  return entries.length ? Object.fromEntries(entries) : null
}

export function buildDisplayMetadata(
  meta: Record<string, unknown> | null,
  showPilInfo: boolean,
): unknown | null {
  return buildDisplayMetadataFromNormalized(normalizeMetadataRecord(meta), showPilInfo)
}

export function buildJsonRenderNode(
  value: unknown,
  path: MetadataPathSegment[] = [],
): JsonRenderNode {
  if (value === null) return { kind: 'null', text: 'null' }
  if (value === undefined) return { kind: 'undefined', text: 'undefined' }
  if (typeof value === 'string') {
    return { kind: 'string', text: JSON.stringify(value) }
  }
  if (typeof value === 'number') {
    return { kind: 'number', text: String(value) }
  }
  if (typeof value === 'boolean') {
    return { kind: 'boolean', text: value ? 'true' : 'false' }
  }
  if (Array.isArray(value)) {
    return {
      kind: 'array',
      items: value.map((item, idx) => buildJsonRenderNode(item, [...path, idx])),
    }
  }
  if (isPlainObject(value)) {
    return {
      kind: 'object',
      entries: Object.keys(value).map((key) => {
        const nextPath = [...path, key]
        return {
          key,
          path: nextPath,
          value: buildJsonRenderNode(value[key], nextPath),
        }
      }),
    }
  }
  return { kind: 'fallback', text: String(value) }
}

export function formatPathLabel(path: Array<string | number>): string {
  let current = ''
  for (const segment of path) {
    current = appendPath(current, segment)
  }
  return current || '(root)'
}

export function getValueAtPath(root: unknown, path: readonly MetadataPathSegment[]): unknown {
  let current: unknown = root
  for (const segment of path) {
    // Quick View starts with the original record. Descend through embedded
    // JSON just as the metadata viewer does, keeping a string leaf verbatim.
    if (typeof current === 'string') current = normalizeMetadata(current)
    if (typeof segment === 'number') {
      if (!Array.isArray(current)) return undefined
      current = current[segment]
      continue
    }
    if (!isPlainObject(current) || !Object.prototype.hasOwnProperty.call(current, segment)) return undefined
    current = current[segment]
  }
  return current
}

export function formatCopyValue(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (value === null) return 'null'
  if (typeof value === 'string') return value || '""'
  try {
    return JSON.stringify(value, null, 1)
  } catch {
    return String(value)
  }
}

export interface MetadataPathCopyPayload {
  pathLabel: string
  copyText: string
}

export function buildMetadataPathCopyPayload(
  root: unknown,
  path: MetadataPathSegment[],
): MetadataPathCopyPayload {
  const value = getValueAtPath(root, path)
  return {
    pathLabel: formatPathLabel(path),
    copyText: formatCopyValue(value),
  }
}

export function hasPilInfoMetadata(meta: Record<string, unknown> | null): boolean {
  return containsMetadata(meta?.pil_info)
}

export function buildCompareMetadataMatrix(
  entries: CompareMetadataMatrixInput[],
  options: BuildCompareMetadataMatrixOptions,
): CompareMetadataMatrixResult | null {
  return buildCompareMetadataMatrixFromNormalized(
    entries.map((entry) => ({
      path: entry.path,
      label: entry.label,
      normalizedMeta: normalizeMetadataRecord(entry.meta),
    })),
    options,
  )
}

export function buildCompareMetadataMatrixFromNormalized(
  entries: CompareMetadataNormalizedMatrixInput[],
  options: BuildCompareMetadataMatrixOptions,
): CompareMetadataMatrixResult | null {
  if (entries.length < 2) return null

  const columns: CompareMetadataColumn[] = entries.map((entry) => ({
    path: entry.path,
    label: entry.label,
  }))
  const maps: Array<Map<string, unknown>> = entries.map((entry) => {
    const out = new Map<string, unknown>()
    const displayed = buildDisplayMetadataFromNormalized(entry.normalizedMeta, options.includePilInfo)
    if (displayed != null) {
      flattenMeta(displayed, '', out, 0, options)
    }
    return out
  })
  const allKeys = new Set<string>()
  for (const map of maps) {
    for (const key of map.keys()) {
      allKeys.add(key)
    }
  }
  const sortedKeys = Array.from(allKeys).sort(metadataNameOrder.compare)

  const rows: CompareMetadataMatrixRow[] = []
  let missingValues = 0
  for (const key of sortedKeys) {
    const values = maps.map((map) => map.get(key))
    const present = values.filter((value) => value !== undefined)
    const missingCount = values.length - present.length
    if (!missingCount && new Set(present.map(toComparableString)).size < 2) continue
    const mixedTypes = present.some((value) => typeof value !== typeof present[0])
    rows.push({
      key,
      values: values.map((value) => comparisonValue(value, mixedTypes)),
      missingCount,
    })
    missingValues += missingCount
  }

  return {
    columns,
    rows,
    summary: {
      differingRows: rows.length,
      missingValues,
      totalRows: allKeys.size,
    },
  }
}
