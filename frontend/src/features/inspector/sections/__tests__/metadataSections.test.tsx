import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { buildJsonRenderNode, type CompareMetadataMatrixResult } from '../../model/metadataCompare'
import { BasicsSection } from '../BasicsSection'
import { CompareMatrixTable } from '../CompareMatrixTable'
import { CompareMetadataSection } from '../CompareMetadataSection'
import { InspectorFilename } from '../InspectorFilename'
import { MetadataSection } from '../MetadataSection'
import { OverviewSection } from '../OverviewSection'
import { QuickViewSection } from '../QuickViewSection'
import { buildGifExportTooltip, SelectionExportSection } from '../SelectionExportSection'

const noop = (..._args: unknown[]) => {}
const noopPath = (_path: Array<string | number>) => {}

function buildCompareMatrix(): CompareMetadataMatrixResult {
  return {
    columns: [
      {
        path: '/images/a.png',
        label: 'a.png',
      },
      {
        path: '/images/b.png',
        label: 'b.png',
      },
      {
        path: '/images/c.png',
        label: 'c.png',
      },
    ],
    rows: [
      {
        key: 'prompt.steps',
        values: ['24', '30', '24'].map((text) => ({ text, copyText: text })),
        missingCount: 0,
      },
      {
        key: 'model',
        values: [null, { text: 'flux-dev', copyText: 'flux-dev' }, { text: 'flux-dev', copyText: 'flux-dev' }],
        missingCount: 1,
      },
    ],
    summary: {
      differingRows: 2,
      missingValues: 1,
      totalRows: 2,
    },
  }
}

describe('inspector metadata section rendering', () => {
  function renderSelection(count: number) {
    return renderToStaticMarkup(
      <OverviewSection
        open
        onToggle={noop}
        selectedCount={count}
        totalSize={4096}
        compareExportLabelsText=""
        onCompareExportLabelsTextChange={noop}
        compareExportEmbedMetadata
        onCompareExportEmbedMetadataChange={noop}
        compareExportReverseOrder={false}
        onCompareExportReverseOrderChange={noop}
        compareExportHighQualityGif={false}
        onCompareExportHighQualityGifChange={noop}
        compareExportBusy={false}
        compareExportMode={null}
        onComparisonExport={noop}
        compareExportError={null}
      />,
    )
  }

  it.each([2, 3, 12])('keeps both export formats available for %i selected images', count => {
    const html = renderSelection(count)
    expect(html).toContain('Export labels')
    expect(html).toContain('One label per image')
    expect(html).toContain('Export PNG')
    expect(html).toContain('Export GIF')
    expect(html).not.toContain('Compare')
    expect(html).not.toContain('disabled=')
  })

  it.each([13, 24])('keeps GIF controls usable at %i images while explaining the PNG limit', count => {
    const html = renderSelection(count)
    expect(html).toContain('PNG supports up to 12 images.')
    expect(html).not.toContain('Export PNG')
    expect(html).toContain('Export GIF')
    expect(html).not.toContain('disabled=')
  })

  it.each([
    [1, 'Comparison export requires at least 2 selected images.'],
    [25, 'Export up to 12 images as PNG or 24 as GIF.'],
  ] as const)('replaces unusable export controls with the limits at %i images', (count, message) => {
    const html = renderSelection(count)
    expect(html).toContain(message)
    expect(html).not.toContain('Export PNG')
    expect(html).not.toContain('Export GIF')
    expect(html).not.toContain('<textarea')
    expect(html).not.toContain('<input')
  })

  it('keeps a wrap opportunity after the folder when the filename is a numbered suffix', () => {
    const name = 'Valley picks/meadow_008945.jpg'
    const html = renderToStaticMarkup(
      <InspectorFilename filename={name} path={`/${name}`} copied={false} onCopy={noop} />,
    )
    expect(html).toContain('Valley picks/<wbr/>')
    expect(html).toContain(`aria-label="Copy image path /${name}"`)
  })

  it('renders metadata copy status with typed metadata output', () => {
    const html = renderToStaticMarkup(
      <MetadataSection
        open
        onToggle={noop}
        metadataLoading={false}
        metadataActionLabel="Copy all"
        metadataActionAriaLabel="Copy all metadata"
        onMetadataAction={noop}
        metadataActionDisabled={false}
        hasPilInfo
        showPilInfo={false}
        onToggleShowPilInfo={noop}
        metaValueCopiedPath="prompt.values[0].score"
        metaHeightClass="h-48"
        metaLoaded
        metaDisplayNode={buildJsonRenderNode({ prompt: { values: [{ score: 0.72 }] } })}
        metaContent=""
        metaError={null}
        onMetaPathCopy={noopPath}
      />,
    )

    expect(html).toContain('Show file info')
    expect(html).toContain('Copied ')
    expect(html).toContain('aria-description="prompt.values[0].score"')
    expect(html).toContain('aria-label="Copy value of &quot;prompt&quot;"')
    expect(html).toContain('aria-label="Copy value of &quot;score&quot;: 0.72"')
  })

  it('keeps dataset values copyable at full precision and extra fields behind a closed disclosure', () => {
    const html = renderToStaticMarkup(
      <BasicsSection
        open
        onToggle={noop}
        multi={false}
        onFindSimilar={noop}
        canFindSimilar
        canWrite
        star={null}
        onSelectStar={noop}
        readDecision={() => []}
        onApplyConflict={noop}
        onKeepTheirs={noop}
        currentItem={{
          path: '/images/a.jpg',
          size: 2048,
          width: 512,
          height: 512,
          mime: 'image/jpeg',
          source: '/images/a.jpg',
          metrics: {
            rating: 0.82156977, rating_model_10: 4.2, rating_model_2: 7.6, style: 5, missing: null, constructor: 0,
            loss: 0.018080000000000002, mean_error: 0.1019919011993, seed: 9007199254740991,
            near_threshold: 0.9999999999999999,
          },
          metric_labels: { style: 'Low key' },
        }}
        metricDisplayNames={{}}
        sourceValue="/images/a.jpg"
        copiedField={null}
        onCopyInfo={noop}
        metricsExpanded={false}
        onToggleMetricsExpanded={noop}
        metricsPreviewLimit={12}
        tableFields={{
          image_id: 123,
          reviewed: false,
          flags: ['urgent', 0],
          blank: null,
          score_reasoning: 'strong detail retention across the frame',
        }}
      />,
    )

    expect(html).toContain('Dataset metrics')
    expect(html).toContain('aria-label="Copy rating"')
    expect(html).toContain('title="0.82156977"')
    expect(html).toContain('>0.82156977</span>')
    expect(html).toContain('>≈0.1019919</span>')
    expect(html).toContain('aria-description="0.1019919011993"')
    expect(html).toContain('>9007199254740991</span>')
    expect(html).toContain('>≈0.01808</span>')
    expect(html).toContain('title="0.018080000000000002"')
    expect(html).toContain('>≈1</span>')
    expect(html).toContain('title="0.9999999999999999"')
    expect(html).toContain('title="Low key"')
    expect(html).toContain('aria-label="Copy constructor"')
    expect(html).toContain('>0</span>')
    expect(html).not.toContain('metric:missing')
    expect(html).toContain('Other table fields (5)')
    expect(html).toContain('aria-label="Copy image_id"')
    expect(html).toContain('aria-label="Copy reviewed"')
    expect(html).toContain('title="false"')
    expect(html).toContain('aria-label="Copy flags"')
    expect(html).toContain('disabled="" aria-label="Copy blank"')
    expect(html).toContain('aria-label="Copy Dimensions"')
    expect(html).toContain('aria-label="Copy Source"')
    expect(html).not.toContain('lucide-copy')
    expect(html.indexOf('metric:rating_model_2')).toBeLessThan(html.indexOf('metric:rating_model_10'))
    expect(html).not.toContain('<details open')
    expect(html).toContain('score_reasoning')
    expect(html).toContain('strong detail retention across the frame')
  })

  it('keeps file-only images compact and distinguishes a genuinely empty record', () => {
    const render = (hasPilInfo: boolean, showPilInfo = false, open = true) => renderToStaticMarkup(
      <MetadataSection
        open={open}
        onToggle={noop}
        metadataLoading={false}
        metadataActionLabel="Copy all"
        metadataActionAriaLabel="Copy all metadata"
        onMetadataAction={noop}
        metadataActionDisabled={false}
        hasPilInfo={hasPilInfo}
        showPilInfo={showPilInfo}
        onToggleShowPilInfo={noop}
        metaValueCopiedPath={null}
        metaHeightClass="h-32"
        metaLoaded
        metaDisplayNode={hasPilInfo ? buildJsonRenderNode({ pil_info: { mode: 'RGB' } }) : null}
        metaContent="No embedded metadata"
        metaError={null}
        onMetaPathCopy={noopPath}
        sortableEnabled
      />,
    )

    const compact = render(true)
    expect(compact).toContain('aria-expanded="false"')
    expect(compact).toContain('Show file info')
    expect(compact).toContain('Copy all metadata')
    expect(compact).not.toContain('No embedded metadata')
    expect(compact).toContain('hidden=""')
    const revealed = render(true, true, false)
    expect(revealed).toContain('aria-expanded="true"')
    expect(revealed).toContain('Hide file info')
    expect(revealed).toContain('RGB')
    const empty = render(false)
    expect(empty).toContain('No embedded metadata')
    expect(empty).toContain('Reorder Metadata')
    expect(empty).not.toMatch(/aria-expanded|inspector-section-body/)
    expect(empty).not.toContain('Copy all metadata')
    expect(empty).not.toContain('Show file info')
  })

  it('renders quick view rows with copy feedback and collapsed custom path controls', () => {
    const html = renderToStaticMarkup(
      <QuickViewSection
        open
        onToggle={noop}
        rows={[
          {
            id: 'default:prompt',
            label: 'Prompt',
            value: 'character portrait',
            sourcePath: 'quick_view_defaults.prompt',
          },
          {
            id: 'default:model',
            label: 'Model',
            value: '',
            sourcePath: 'quick_view_defaults.model',
          },
          {
            id: 'custom:quick_fields.parameters',
            label: 'quick_fields.parameters',
            value: 'steps=24,cfg=7',
            sourcePath: 'quick_fields.parameters',
          },
        ]}
        quickViewCopiedRowId="default:prompt"
        onCopyQuickViewValue={noop}
        quickViewCustomPathsDraft={'quick_fields.parameters\nfound_text_chunks[0].keyword'}
        onQuickViewCustomPathsDraftChange={noop}
        onSaveQuickViewCustomPaths={noop}
        quickViewCustomPathsError={null}
      />,
    )

    expect(html).toContain('Quick View')
    expect(html).toContain('Prompt')
    expect(html).toContain('quick_fields.parameters')
    expect(html).toContain('character portrait')
    expect(html).toContain('class="ui-kv-value quick-view-value')
    expect(html).toContain('title="character portrait"')
    expect(html).toContain('Prompt copied')
    expect(html).toContain('aria-label="Copy Prompt"')
    expect(html).toContain('disabled="" aria-label="Copy Model"')
    expect(html).not.toContain('lucide-copy')
    expect(html).toContain('Custom JSON paths')
    expect(html).not.toContain('Save fields')
    expect(html).not.toContain('Supported syntax: dot paths and [index].')
  })

  it('does not synthesize placeholder rows for an empty settled quick view', () => {
    const html = renderToStaticMarkup(
      <QuickViewSection
        open
        onToggle={noop}
        rows={[]}
        quickViewCopiedRowId={null}
        onCopyQuickViewValue={noop}
        quickViewCustomPathsDraft=""
        onQuickViewCustomPathsDraftChange={noop}
        onSaveQuickViewCustomPaths={noop}
        quickViewCustomPathsError={null}
      />,
    )

    expect(html).toContain('Toggle custom JSON paths')
    expect(html).not.toContain('quick-view-placeholder')
  })

  it('offers a single disclosure to request metadata when automatic loading is off', () => {
    const html = renderToStaticMarkup(
      <CompareMetadataSection
        open={false}
        onToggle={noop}
        compareMetaState="idle"
        compareMetaError={null}
        compareColumns={[]}
        hasPilInfo={false}
        compareIncludePilInfo={false}
        onToggleCompareIncludePilInfo={noop}
        onReload={noop}
        compareCopiedPath={null}
        onCopyCompareValue={noop}
        compareMatrix={null}
        compareSelectionTruncatedCount={0}
      />,
    )
    expect(html).toContain('Metadata differences')
    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toContain('Reload metadata')
  })

  it('renders table-oriented compare metadata with summary and over-cap messaging', () => {
    const html = renderToStaticMarkup(
      <CompareMetadataSection
        open
        onToggle={noop}
        compareMetaState="loaded"
        compareMetaError={null}
        compareColumns={[
          { path: '/images/a.png', label: 'a.png' },
          { path: '/images/b.png', label: 'b.png' },
          { path: '/images/c.png', label: 'c.png' },
        ]}
        hasPilInfo
        compareIncludePilInfo={false}
        onToggleCompareIncludePilInfo={noop}
        onReload={noop}
        compareCopiedPath={null}
        onCopyCompareValue={noop}
        compareMatrix={buildCompareMatrix()}
        compareSelectionTruncatedCount={1}
      />,
    )

    expect(html).toContain('Metadata differences')
    expect(html).toContain('Reload metadata')
    expect(html).toContain('First 3 of 4 images')
    expect(html).toContain('Path')
    expect(html.replaceAll('<wbr/>', '')).toContain('prompt.steps')
    expect(html).toContain('2 rows')
    expect(html).toContain('1 missing value')
    expect(html).toContain('flux-dev')
    expect(html).toContain('scope="row"')
    expect(html).toContain('scope="col"')
    expect(html).toContain('Missing value')
    expect(html).not.toContain('Copy model from a.png')
    expect(html).toContain('Copy model from b.png')
  })

  it('keeps the first page bounded with a way to reach every remaining field', () => {
    const matrix = buildCompareMatrix()
    matrix.rows = Array.from({ length: 121 }, (_, index) => ({
      ...matrix.rows[0],
      key: `field${index}`,
    }))
    const render = () => renderToStaticMarkup(
      <CompareMatrixTable matrix={matrix} onCopyCompareValue={noop} />,
    )
    const first = render()
    expect(first).toContain('Copy path field119')
    expect(first).not.toContain('Copy path field120')
    expect(first).toContain('Show more')
    matrix.rows.push({ ...matrix.rows[0], key: 'pil_info.format' })
    expect(render()).toContain('Copy path pil_info.format')
    matrix.rows = matrix.rows.slice(0, 120)
    expect(render()).not.toContain('Show more')
  })

  it('keeps distinct chunk paths and nested text fields distinguishable', () => {
    const matrix = buildCompareMatrix()
    matrix.rows = [
      'found_text_chunks[0].text.steps',
      'found_text_chunks[1].text.steps',
      'found_text_chunks[1].text.nested.text.steps',
    ].map((key) => ({ ...matrix.rows[0], key }))
    const html = renderToStaticMarkup(
      <CompareMatrixTable matrix={matrix} onCopyCompareValue={noop} />,
    )
    expect(html).toContain('Copy found_text_chunks[0].text.steps from a.png')
    expect(html).toContain('Copy found_text_chunks[1].text.steps from a.png')
    expect(html).toContain('Copy nested.text.steps from a.png')
  })

  it('renders compare metadata errors when compare loading fails', () => {
    const html = renderToStaticMarkup(
      <CompareMetadataSection
        open
        onToggle={noop}
        compareMetaState="error"
        compareMetaError="metadata failed"
        compareColumns={[
          { path: '/images/a.png', label: 'a.png' },
          { path: '/images/b.png', label: 'b.png' },
        ]}
        hasPilInfo
        compareIncludePilInfo={false}
        onToggleCompareIncludePilInfo={noop}
        onReload={noop}
        compareCopiedPath={null}
        onCopyCompareValue={noop}
        compareMatrix={null}
        compareSelectionTruncatedCount={0}
      />,
    )

    expect(html).toContain('metadata failed')
  })

  it('describes both GIF quality and Export GIF with one shared hint', () => {
    const html = renderToStaticMarkup(
      <SelectionExportSection
        selectedCount={2}
        compareExportLabelsText=""
        onCompareExportLabelsTextChange={noop}
        compareExportEmbedMetadata
        onCompareExportEmbedMetadataChange={noop}
        compareExportReverseOrder={false}
        onCompareExportReverseOrderChange={noop}
        compareExportHighQualityGif={false}
        onCompareExportHighQualityGifChange={noop}
        compareExportBusy={false}
        compareExportMode={null}
        onComparisonExport={noop}
        compareExportError={null}
      />,
    )

    expect(html).toContain('Export PNG')
    expect(html).toContain('Export GIF')
    expect(html).toContain(buildGifExportTooltip(false))
    const hintId = html.match(/<span id="([^"]+)" class="export-gif-hint"/)?.[1]
    expect(hintId).toBeTruthy()
    const descriptions = Array.from(html.matchAll(/aria-describedby="([^"]+)"/g), ([, id]) => id)
    expect(descriptions).toEqual([hintId, hintId])
    expect(html).not.toContain('>GIF mode:')
  })

  it('keeps GIF guidance available while a PNG is exporting at the high quality GIF setting', () => {
    const html = renderToStaticMarkup(
      <SelectionExportSection
        selectedCount={2}
        compareExportLabelsText=""
        onCompareExportLabelsTextChange={noop}
        compareExportEmbedMetadata
        onCompareExportEmbedMetadataChange={noop}
        compareExportReverseOrder={false}
        onCompareExportReverseOrderChange={noop}
        compareExportHighQualityGif
        onCompareExportHighQualityGifChange={noop}
        compareExportBusy
        compareExportMode="png"
        onComparisonExport={noop}
        compareExportError={null}
      />,
    )

    expect(html).toContain('Export GIF')
    expect(html).toContain('Exporting…')
    expect(html).toContain('disabled=""')
    expect(html).toContain(buildGifExportTooltip(true))
  })
})
