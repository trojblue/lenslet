import { describe, expect, it } from 'vitest'
import { FetchError } from '../../../lib/fetcher'
import {
  DEFAULT_EXPORT_COMPARISON_EMBED_METADATA,
  EXPORT_COMPARISON_MIN_SELECTIONS_MESSAGE,
  MAX_EXPORT_COMPARISON_LABEL_CHARS,
  MAX_EXPORT_COMPARISON_PATHS_V2,
  MAX_EXPORT_COMPARISON_PATHS_V2_GIF,
  buildComparisonExportFilename,
  buildExportComparisonPayload,
  buildExportComparisonV2MaxPathsMessage,
} from '../compareExportBoundary'
import {
  buildInspectorComparisonExportPayload,
  comparisonExportError,
  labelsForOrderedPaths,
  reconcileExportLabels,
} from '../hooks/useInspectorCompareExport'
import { selectionExportLimits } from '../sections/SelectionExportSection'

describe('comparison export drafts', () => {
  const paths = ['/picks/photo.jpg', '/rejected/photo.jpg']
  const draft = { paths, text: 'A\nB' }
  const initial = { scopeKey: 'source', draft, presented: draft }

  it.each(['png', 'gif'] as const)('restores the same labels after reviewing an update for %s', (outputFormat) => {
    const reviewing = reconcileExportLabels(initial, 'source', null, false)
    const returned = reconcileExportLabels(reviewing, 'source', paths, false)
    expect(returned).toBe(initial)
    const result = buildInspectorComparisonExportPayload({
      selectedPaths: paths,
      labelsText: returned.presented?.text ?? '',
      embedMetadata: false,
      reverseOrder: true,
      outputFormat,
      highQualityGif: false,
    })
    expect(result).toMatchObject({ ok: true, payload: { paths, labels: ['A', 'B'], embed_metadata: false } })
  })

  it('preserves the exact draft during a refresh of the same selected files', () => {
    const pending = reconcileExportLabels(initial, 'source', [...paths], true)
    expect(pending).toBe(initial)
    expect(labelsForOrderedPaths(draft.paths, draft.text, [])).toBe('')
    expect(reconcileExportLabels(pending, 'source', [...paths], false)).toBe(initial)
  })

  it('keeps retained labels intact while retiring removed paths from a hidden draft', () => {
    const next = [paths[1], '/new/photo.jpg']
    const pending = reconcileExportLabels(initial, 'source', next, true)
    expect(pending.presented).toBe(draft)
    const returned = reconcileExportLabels(pending, 'source', paths, false)
    expect(returned.presented).toEqual({ paths, text: '\nB' })
  })

  it('clears the draft on a real single selection, deselection or a change of image column', () => {
    for (const selection of [[paths[0]], []]) {
      const removed = reconcileExportLabels(initial, 'source', selection, true)
      expect(reconcileExportLabels(removed, 'source', paths, false).presented).toBeUndefined()
    }
    expect(reconcileExportLabels(initial, 'alternate', null, true)).toEqual({ scopeKey: 'alternate' })
  })
})

describe('comparison export helpers', () => {
  it('gives a recovery action without showing private server details', () => {
    const source = 'https://invalid.test/private?signature=secret'
    const failure = (error: string) => new FetchError(400, source, '/export-comparison', { error, message: source })
    expect(comparisonExportError(failure('metadata_too_large'))).toMatchObject({
      field: 'metadata', message: expect.stringContaining('Turn off Embed metadata'),
    })
    expect(comparisonExportError(failure('invalid_labels')).field).toBe('labels')
    expect(comparisonExportError(failure('export_too_large')).message).toContain('fewer or smaller images')
    const stale = new FetchError(409, source, '/export-comparison', { detail: 'image_column_changed' })
    expect(comparisonExportError(stale).message).toBe('The image column changed. Select the images again.')
    expect(comparisonExportError(failure('export_failed')).message).not.toContain('secret')
  })

  it('keeps labels on the same photos when order or membership changes', () => {
    const paths = ['/wave.jpg', '/bridge.jpg', '/lake.jpg']
    const labels = 'Water\nForest\n'
    expect(labelsForOrderedPaths(paths, labels, [...paths])).toBe(labels)
    expect(labelsForOrderedPaths(paths, labels, [...paths].reverse())).toBe('\nForest\nWater')
    expect(labelsForOrderedPaths(paths, labels, ['/new.jpg', '/bridge.jpg'])).toBe('\nForest')
    expect(labelsForOrderedPaths(paths, labels, ['/wave.jpg'])).toBe('')
  })

  it('keeps metadata embedding enabled by default', () => {
    expect(DEFAULT_EXPORT_COMPARISON_EMBED_METADATA).toBe(true)
  })

  it('builds v2 payloads for 2-path exports', () => {
    const result = buildExportComparisonPayload({
      paths: ['/a.png', '/b.png'],
      labelsText: 'Prompt A\nPrompt B',
      embedMetadata: true,
      reverseOrder: false,
      outputFormat: 'png',
      highQualityGif: false,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.payload.v).toBe(2)
    expect(result.payload.paths).toEqual(['/a.png', '/b.png'])
    expect(result.payload.labels).toEqual(['Prompt A', 'Prompt B'])
    expect(result.payload.reverse_order).toBe(false)
    expect(result.payload.embed_metadata).toBe(true)
    expect(result.payload.output_format).toBe('png')
  })

  it('preserves second-line mapping when first line is blank', () => {
    const result = buildExportComparisonPayload({
      paths: ['/a.png', '/b.png'],
      labelsText: '\nPrompt B',
      embedMetadata: true,
      reverseOrder: false,
      outputFormat: 'png',
      highQualityGif: false,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.payload.labels).toEqual(['', 'Prompt B'])
  })

  it('validates label count against selected paths', () => {
    const result = buildExportComparisonPayload({
      paths: ['/a.png', '/b.png'],
      labelsText: 'A\nB\nC',
      embedMetadata: true,
      reverseOrder: false,
      outputFormat: 'png',
      highQualityGif: false,
    })

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain('at most 2 label lines')
  })

  it('counts Unicode code points against the per-label server limit', () => {
    const label = '🌊'.repeat(MAX_EXPORT_COMPARISON_LABEL_CHARS)
    const args = {
      paths: ['/a.png', '/b.png'],
      embedMetadata: true,
      reverseOrder: false,
      outputFormat: 'png' as const,
      highQualityGif: false,
    }
    const ready = buildExportComparisonPayload({ ...args, labelsText: label })
    expect(ready).toMatchObject({ ok: true, payload: { labels: [label] } })
    expect(buildExportComparisonPayload({ ...args, labelsText: label + '山' }).ok).toBe(false)
    const tooLong = 'é'.repeat(MAX_EXPORT_COMPARISON_LABEL_CHARS + 1)
    expect(buildExportComparisonPayload({ ...args, labelsText: tooLong }).ok).toBe(false)
  })

  it('rejects payloads with fewer than 2 valid paths', () => {
    const tooFew = buildExportComparisonPayload({
      paths: ['/a.png'],
      labelsText: '',
      embedMetadata: true,
      reverseOrder: false,
      outputFormat: 'png',
      highQualityGif: false,
    })
    expect(tooFew.ok).toBe(false)
    if (!tooFew.ok) {
      expect(tooFew.message).toContain(EXPORT_COMPARISON_MIN_SELECTIONS_MESSAGE)
    }

    const hasBlank = buildExportComparisonPayload({
      paths: ['/a.png', '   ', '/c.png'],
      labelsText: '',
      embedMetadata: true,
      reverseOrder: false,
      outputFormat: 'png',
      highQualityGif: false,
    })
    expect(hasBlank.ok).toBe(false)
    if (!hasBlank.ok) {
      expect(hasBlank.message).toContain(EXPORT_COMPARISON_MIN_SELECTIONS_MESSAGE)
    }
  })

  it('sets reverse_order when reverse export is requested', () => {
    const result = buildExportComparisonPayload({
      paths: ['/a.png', '/b.png'],
      labelsText: 'A\nB',
      embedMetadata: false,
      reverseOrder: true,
      outputFormat: 'png',
      highQualityGif: false,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.payload.reverse_order).toBe(true)
    expect(result.payload.paths).toEqual(['/a.png', '/b.png'])
    expect(result.payload.labels).toEqual(['A', 'B'])
    expect(result.payload.output_format).toBe('png')
  })

  it('builds ASCII-safe timestamped filenames', () => {
    const at = new Date('2026-02-08T03:54:37Z')
    expect(buildComparisonExportFilename(false, 'png', at)).toBe('comparison_20260208_035437.png')
    expect(buildComparisonExportFilename(true, 'png', at)).toBe('comparison_reverse_20260208_035437.png')
    expect(buildComparisonExportFilename(false, 'gif', at)).toBe('comparison_20260208_035437.gif')
  })

  it('allows GIF payloads above the PNG path limit', () => {
    const paths = Array.from({ length: MAX_EXPORT_COMPARISON_PATHS_V2 + 1 }, (_, idx) => `/f${idx}.png`)
    const labelsText = Array.from({ length: MAX_EXPORT_COMPARISON_PATHS_V2 + 1 }, (_, idx) => `L${idx}`).join('\n')
    const result = buildExportComparisonPayload({
      paths,
      labelsText,
      embedMetadata: true,
      reverseOrder: false,
      outputFormat: 'gif',
      highQualityGif: false,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.payload.paths).toHaveLength(MAX_EXPORT_COMPARISON_PATHS_V2 + 1)
    expect(result.payload.output_format).toBe('gif')
  })

  it('rejects payloads above format-specific max paths', () => {
    const pngTooMany = buildExportComparisonPayload({
      paths: Array.from({ length: MAX_EXPORT_COMPARISON_PATHS_V2 + 1 }, (_, idx) => `/f${idx}.png`),
      labelsText: '',
      embedMetadata: true,
      reverseOrder: false,
      outputFormat: 'png',
      highQualityGif: false,
    })
    expect(pngTooMany.ok).toBe(false)
    if (!pngTooMany.ok) {
      expect(pngTooMany.message).toBe(
        buildExportComparisonV2MaxPathsMessage(MAX_EXPORT_COMPARISON_PATHS_V2, MAX_EXPORT_COMPARISON_PATHS_V2 + 1),
      )
    }

    const gifTooMany = buildExportComparisonPayload({
      paths: Array.from({ length: MAX_EXPORT_COMPARISON_PATHS_V2_GIF + 1 }, (_, idx) => `/f${idx}.png`),
      labelsText: '',
      embedMetadata: true,
      reverseOrder: false,
      outputFormat: 'gif',
      highQualityGif: false,
    })
    expect(gifTooMany.ok).toBe(false)
    if (!gifTooMany.ok) {
      expect(gifTooMany.message).toBe(
        buildExportComparisonV2MaxPathsMessage(MAX_EXPORT_COMPARISON_PATHS_V2_GIF, MAX_EXPORT_COMPARISON_PATHS_V2_GIF + 1),
      )
    }
  })

  it('builds inspector export payloads directly from selected paths', () => {
    const result = buildInspectorComparisonExportPayload({
      selectedPaths: ['/a.png', '/b.png'],
      labelsText: '',
      embedMetadata: true,
      reverseOrder: false,
      outputFormat: 'png',
      highQualityGif: false,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.payload.v).toBe(2)
    expect(result.payload.paths).toEqual(['/a.png', '/b.png'])
  })

  it('keeps each format available through its limit and combines the guidance once', () => {
    expect(selectionExportLimits(1)).toEqual({
      png: false, gif: false, message: EXPORT_COMPARISON_MIN_SELECTIONS_MESSAGE,
    })
    for (const count of [2, MAX_EXPORT_COMPARISON_PATHS_V2]) {
      expect(selectionExportLimits(count)).toEqual({ png: true, gif: true, message: '' })
    }
    for (const count of [MAX_EXPORT_COMPARISON_PATHS_V2 + 1, MAX_EXPORT_COMPARISON_PATHS_V2_GIF]) {
      expect(selectionExportLimits(count)).toEqual({
        png: false, gif: true, message: 'PNG supports up to 12 images.',
      })
    }
    expect(selectionExportLimits(MAX_EXPORT_COMPARISON_PATHS_V2_GIF + 1)).toEqual({
      png: false, gif: false, message: 'Export up to 12 images as PNG or 24 as GIF.',
    })
  })
})
