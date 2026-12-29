import type {
  ExportComparisonOutputFormat,
  ExportComparisonRequest,
  ExportComparisonRequestV2,
} from '../../lib/types'

export const MAX_EXPORT_COMPARISON_PATHS_V2 = 12
export const MAX_EXPORT_COMPARISON_PATHS_V2_GIF = 24
export const MAX_EXPORT_COMPARISON_LABEL_CHARS = 120
export const DEFAULT_EXPORT_COMPARISON_EMBED_METADATA = true
export const EXPORT_COMPARISON_MIN_SELECTIONS_MESSAGE =
  'Comparison export requires at least 2 selected images.'

export function buildExportComparisonV2MaxPathsMessage(maxPaths: number, selectedCount: number): string {
  return `Comparison export supports up to ${maxPaths} selections (selected ${selectedCount}).`
}

export type ExportComparisonPayloadV2Args = {
  paths: string[]
  labelsText: string
  embedMetadata: boolean
  reverseOrder: boolean
  outputFormat: ExportComparisonOutputFormat
  highQualityGif: boolean
}

export type ExportComparisonPayloadResult =
  | { ok: true; payload: ExportComparisonRequest }
  | { ok: false; message: string }

function validateLabelLines(
  labelsText: string,
  maxLines: number,
): { ok: true; labels: string[] | undefined } | { ok: false; message: string } {
  const text = labelsText.replace(/\r\n?/g, '\n').replace(/\n+$/, '')
  if (!text) return { ok: true, labels: undefined }
  const lines = text.split('\n')
  if (lines.length > maxLines) {
    return {
      ok: false,
      message: `Enter at most ${maxLines} label lines (one per selected image).`,
    }
  }

  const sanitized = lines.map(line => line.replace(/[\u0000-\u001f\u007f]/g, '').trim())
  // Match the server's code point count. A valid label needs at most two UTF-16 units per point.
  const limit = MAX_EXPORT_COMPARISON_LABEL_CHARS
  const hasTooLongLabel = sanitized.some((label) => label.length > 2 * limit || Array.from(label).length > limit)
  if (hasTooLongLabel) {
    return {
      ok: false,
      message: `Each label must be at most ${limit} characters.`,
    }
  }

  return { ok: true, labels: sanitized.some(Boolean) ? sanitized : undefined }
}

export function buildExportComparisonPayload(
  args: ExportComparisonPayloadV2Args,
): ExportComparisonPayloadResult {
  const { paths, labelsText, embedMetadata, reverseOrder, outputFormat, highQualityGif } = args
  const normalizedPaths = paths.map(path => path.trim()).filter(Boolean)
  if (normalizedPaths.length < 2 || normalizedPaths.length !== paths.length) {
    return { ok: false, message: EXPORT_COMPARISON_MIN_SELECTIONS_MESSAGE }
  }

  const maxPaths = outputFormat === 'gif' ? MAX_EXPORT_COMPARISON_PATHS_V2_GIF : MAX_EXPORT_COMPARISON_PATHS_V2
  if (normalizedPaths.length > maxPaths) {
    return {
      ok: false,
      message: buildExportComparisonV2MaxPathsMessage(maxPaths, normalizedPaths.length),
    }
  }

  const labelsResult = validateLabelLines(labelsText, normalizedPaths.length)
  if (!labelsResult.ok) return labelsResult

  const payload: ExportComparisonRequestV2 = {
    v: 2,
    paths: normalizedPaths as ExportComparisonRequestV2['paths'],
    embed_metadata: embedMetadata,
    reverse_order: reverseOrder,
    output_format: outputFormat,
    high_quality_gif: highQualityGif,
  }
  if (labelsResult.labels) {
    payload.labels = labelsResult.labels
  }
  return { ok: true, payload }
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

export function buildComparisonExportFilename(
  reverseOrder: boolean,
  outputFormat: ExportComparisonOutputFormat,
  now: Date = new Date(),
): string {
  const y = now.getUTCFullYear()
  const m = pad2(now.getUTCMonth() + 1)
  const d = pad2(now.getUTCDate())
  const h = pad2(now.getUTCHours())
  const min = pad2(now.getUTCMinutes())
  const s = pad2(now.getUTCSeconds())
  const suffix = reverseOrder ? '_reverse' : ''
  const extension = outputFormat === 'gif' ? 'gif' : 'png'
  return `comparison${suffix}_${y}${m}${d}_${h}${min}${s}.${extension}`
}
