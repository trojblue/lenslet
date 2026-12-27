import { describe, expect, it } from 'vitest'
import {
  buildMetadataPathCopyPayload,
  buildJsonRenderNode,
  buildCompareMetadataMatrixFromNormalized,
  buildCompareMetadataMatrix,
  buildDisplayMetadataFromNormalized,
  buildDisplayMetadata,
  compareImageLabel,
  formatCopyValue,
  formatPathLabel,
  getValueAtPath,
  hasPilInfoMetadata,
  normalizeMetadataRecord,
  normalizeMetadata,
} from '../metadataCompare'

describe('inspector metadata model utilities', () => {
  it('distinguishes equal filenames while leaving unique labels compact', () => {
    const paths = ['/albums/travel/raw/glow.png', '/albums/nature/raw/glow.png', '/albums/nature/hill.png']
    expect(paths.map((path) => compareImageLabel(path, paths))).toEqual([
      'travel/raw/glow.png', 'nature/raw/glow.png', 'hill.png',
    ])
  })

  it('normalizes JSON-like metadata strings recursively', () => {
    const value = normalizeMetadata({
      prompt: '{"steps": 30, "cfg": 6.5}',
      tags: '["a","b"]',
      list: ['{"x":1}', 'not json'],
    }) as Record<string, unknown>

    expect(value.prompt).toEqual({ steps: 30, cfg: 6.5 })
    expect(value.tags).toEqual(['a', 'b'])
    expect(value.list).toEqual([{ x: 1 }, 'not json'])
  })

  it('builds display metadata and omits pil_info when hidden', () => {
    const meta = {
      author: 'lenslet',
      pil_info: { mode: 'RGB' },
    }
    expect(buildDisplayMetadata(meta, true)).toEqual(meta)
    expect(buildDisplayMetadata(meta, false)).toEqual({
      author: 'lenslet',
    })
  })

  it('reuses normalized metadata for display and compare diff helpers', () => {
    const metaA = {
      prompt: '{"steps": 24, "cfg": 7}',
      pil_info: { mode: 'RGB' },
      nested: { score: 1, tags: ['a', 'b'] },
    }
    const metaB = {
      prompt: '{"steps": 30, "cfg": 6}',
      pil_info: { mode: 'RGBA' },
      nested: { score: 2, tags: ['a', 'b'] },
    }
    const opts = {
      includePilInfo: false,
      maxDepth: 8,
      maxArray: 80,
    }

    const normalizedA = normalizeMetadataRecord(metaA)
    const normalizedB = normalizeMetadataRecord(metaB)
    expect(buildDisplayMetadata(metaA, false)).toEqual(
      buildDisplayMetadataFromNormalized(normalizedA, false),
    )
    expect(buildDisplayMetadata(metaA, true)).toEqual(
      buildDisplayMetadataFromNormalized(normalizedA, true),
    )
    expect(
      buildCompareMetadataMatrix(
        [
          { path: '/a.png', label: 'A', meta: metaA },
          { path: '/b.png', label: 'B', meta: metaB },
        ],
        opts,
      ),
    ).toEqual(
      buildCompareMetadataMatrixFromNormalized(
        [
          { path: '/a.png', label: 'A', normalizedMeta: normalizedA },
          { path: '/b.png', label: 'B', normalizedMeta: normalizedB },
        ],
        opts,
      ),
    )
  })

  it('builds typed render nodes with stable key-path metadata', () => {
    const node = buildJsonRenderNode({
      nested: {
        title: '<unsafe>',
      },
      list: [{ score: 2 }],
    })

    expect(node.kind).toBe('object')
    if (node.kind !== 'object') return

    const nested = node.entries.find((entry) => entry.key === 'nested')
    expect(nested?.path).toEqual(['nested'])
    expect(nested?.value.kind).toBe('object')
    if (!nested || nested.value.kind !== 'object') return

    const title = nested.value.entries.find((entry) => entry.key === 'title')
    expect(title?.path).toEqual(['nested', 'title'])
    expect(title?.value).toEqual({ kind: 'string', text: '"<unsafe>"' })

    const list = node.entries.find((entry) => entry.key === 'list')
    expect(list?.value.kind).toBe('array')
    if (!list || list.value.kind !== 'array') return
    expect(list.value.items).toHaveLength(1)
    const firstItem = list.value.items[0]
    expect(firstItem.kind).toBe('object')
    if (firstItem.kind !== 'object') return
    const score = firstItem.entries.find((entry) => entry.key === 'score')
    expect(score?.path).toEqual(['list', 0, 'score'])
    expect(score?.value).toEqual({ kind: 'number', text: '2' })
  })

  it('formats and resolves metadata paths', () => {
    const root = {
      safe: [{ value: 2 }],
      'needs space': {
        child: true,
      },
    }
    expect(formatPathLabel(['safe', 0, 'value'])).toBe('safe[0].value')
    expect(formatPathLabel(['needs space', 'child'])).toBe('["needs space"].child')
    expect(formatPathLabel([])).toBe('(root)')
    expect(getValueAtPath(root, ['safe', 0, 'value'])).toBe(2)
    expect(getValueAtPath(root, ['missing'])).toBeUndefined()
  })

  it('formats copy text for edge values', () => {
    expect(formatCopyValue(undefined)).toBe('undefined')
    expect(formatCopyValue(null)).toBe('null')
    expect(formatCopyValue('raw')).toBe('raw')
    expect(formatCopyValue({ a: 1 })).toContain('"a": 1')
  })

  it('builds stable metadata path-copy payloads for nested and missing paths', () => {
    const root = {
      prompt: {
        values: [{ score: 0.72 }],
        'needs space': { mode: 'RGB' },
      },
    }

    expect(buildMetadataPathCopyPayload(root, ['prompt', 'values', 0, 'score'])).toEqual({
      pathLabel: 'prompt.values[0].score',
      copyText: '0.72',
    })
    expect(buildMetadataPathCopyPayload(root, ['prompt', 'needs space', 'mode'])).toEqual({
      pathLabel: 'prompt["needs space"].mode',
      copyText: 'RGB',
    })
    expect(buildMetadataPathCopyPayload(root, ['prompt', 'missing'])).toEqual({
      pathLabel: 'prompt.missing',
      copyText: 'undefined',
    })

    const rootPayload = buildMetadataPathCopyPayload(root, [])
    expect(rootPayload.pathLabel).toBe('(root)')
    expect(rootPayload.copyText).toContain('"prompt"')
  })

  it('detects PIL info presence for top-level metadata objects', () => {
    expect(hasPilInfoMetadata({ pil_info: {} })).toBe(false)
    expect(hasPilInfoMetadata({ pil_info: { mode: 'RGB' } })).toBe(true)
    expect(buildDisplayMetadata({ pil_info: {}, exif: {}, xmp: null, quick_fields: {} }, false)).toBeNull()
    expect(buildDisplayMetadata({ count: 0, alpha: false }, false)).toEqual({ count: 0, alpha: false })
    expect(hasPilInfoMetadata({ other: 1 })).toBe(false)
    expect(hasPilInfoMetadata(null)).toBe(false)
  })

  it('omits automatically generated empty containers in single and mixed-format comparisons', () => {
    const plainPng = {
      found_text_chunks: [], pil_info: {}, quick_fields: {},
      quick_view_defaults: { prompt: '', model: '', lora: '' },
    }
    const plainJpeg = { exif: {}, xmp: null, pil_info: { mode: 'RGB' }, quick_fields: {} }
    expect(buildDisplayMetadata(plainPng, true)).toBeNull()
    const matrix = buildCompareMetadataMatrix([
      { path: '/a.png', label: 'A', meta: plainPng },
      { path: '/b.jpg', label: 'B', meta: plainJpeg },
    ], { includePilInfo: false, maxDepth: 8, maxArray: 80 })
    expect(matrix?.summary).toEqual({ totalRows: 0, differingRows: 0, missingValues: 0 })
    expect(matrix?.rows).toEqual([])
  })

  it('distinguishes missing keys, empty strings, nulls, literal dashes and mixed types', () => {
    const matrix = buildCompareMetadataMatrix([
      {
        path: '/a.png', label: 'A',
        meta: { absent: null, dash: '—', empty: '', flag: false, steps: 0, same: 'example', value: null },
      },
      {
        path: '/b.png', label: 'B',
        meta: { empty: 'x', flag: 'false', steps: '0', same: 'example', value: 'null' },
      },
    ], { includePilInfo: false, maxDepth: 8, maxArray: 80 })
    expect(matrix?.summary).toEqual({ totalRows: 7, differingRows: 6, missingValues: 2 })
    const values = Object.fromEntries(matrix!.rows.map(({ key, values }) => [key, values]))
    expect(values.absent).toEqual([{ text: 'null', copyText: 'null' }, null])
    expect(values.dash).toEqual([{ text: '"—"', copyText: '—' }, null])
    expect(values.empty[0]).toEqual({ text: '""', copyText: '""' })
    expect(values.flag.map((cell) => cell?.text)).toEqual(['false', '"false"'])
    expect(values.steps.map((cell) => cell?.text)).toEqual(['0', '"0"'])
    expect(values.value.map((cell) => cell?.text)).toEqual(['null', '"null"'])
  })

  it('compares unexpanded objects by content and preserves the boundaries of array elements', () => {
    const matrix = buildCompareMetadataMatrix([
      { path: '/a.png', label: 'A', meta: { object: { b: 1, a: 'two' }, list: ['a,b', 'c'] } },
      { path: '/b.png', label: 'B', meta: { object: { a: 'two', b: 1 }, list: ['a', 'b,c'] } },
    ], { includePilInfo: false, maxDepth: 1, maxArray: 1 })
    expect(matrix?.rows.map((row) => row.key)).toEqual(['list'])
  })

  it('keeps numbered fields and array indices in reading order', () => {
    const layers = Array.from({ length: 12 }, (_, i) => i)
    const matrix = buildCompareMetadataMatrix([
      { path: '/a.png', label: 'A', meta: { layers, step10: 1, step2: 2 } },
      { path: '/b.png', label: 'B', meta: null },
    ], { includePilInfo: false, maxDepth: 8, maxArray: 80 })
    expect(matrix?.rows.map((row) => row.key)).toEqual([
      ...layers.map((index) => `layers[${index}]`), 'step2', 'step10',
    ])
  })

  it('builds compare matrix rows and excludes pil_info when disabled', () => {
    const matrix = buildCompareMetadataMatrix(
      [
        {
          path: '/a.png',
          label: 'A',
          meta: {
            score: 1,
            onlyA: 'left',
            same: 'value',
            pil_info: { mode: 'RGB' },
          },
        },
        {
          path: '/b.png',
          label: 'B',
          meta: {
            score: 2,
            onlyB: 'right',
            same: 'value',
            pil_info: { mode: 'RGBA' },
          },
        },
      ],
      {
        includePilInfo: false,
        maxDepth: 8,
        maxArray: 80,
      },
    )

    expect(matrix).not.toBeNull()
    expect(matrix?.summary.differingRows).toBe(3)
    expect(matrix?.summary.missingValues).toBe(2)
    expect(matrix?.rows.map((row) => row.key)).toEqual(['onlyA', 'onlyB', 'score'])
  })

  it('includes pil_info keys when matrix opts enable them', () => {
    const matrix = buildCompareMetadataMatrix(
      [
        {
          path: '/a.png',
          label: 'A',
          meta: {
            a: 1,
            b: 2,
            pil_info: { mode: 'RGB' },
          },
        },
        {
          path: '/b.png',
          label: 'B',
          meta: {
            a: 10,
            b: 20,
            pil_info: { mode: 'RGBA' },
          },
        },
      ],
      {
        includePilInfo: true,
        maxDepth: 8,
        maxArray: 80,
      },
    )

    expect(matrix).not.toBeNull()
    expect(matrix?.summary.differingRows).toBe(3)
    expect(matrix?.rows).toHaveLength(3)
    expect(matrix?.rows.some((row) => row.key.startsWith('pil_info'))).toBe(true)
  })

  it('keeps every differing field available to the table', () => {
    const matrix = buildCompareMetadataMatrix(
      [
        {
          path: '/a.png',
          label: 'A',
          meta: {
            a: 1,
            b: 2,
            c: 3,
          },
        },
        {
          path: '/b.png',
          label: 'B',
          meta: {
            a: 10,
            b: 20,
            c: 30,
          },
        },
      ],
      {
        includePilInfo: false,
        maxDepth: 8,
        maxArray: 80,
      },
    )

    expect(matrix).not.toBeNull()
    expect(matrix?.summary.differingRows).toBe(3)
    expect(matrix?.rows.map((row) => row.key)).toEqual(['a', 'b', 'c'])
  })

  it('supports N-way matrix comparison with stable key ordering', () => {
    const matrix = buildCompareMetadataMatrix(
      [
        {
          path: '/a.png',
          label: 'A',
          meta: { zeta: 1, alpha: 1, shared: 'same' },
        },
        {
          path: '/b.png',
          label: 'B',
          meta: { zeta: 2, alpha: 1, beta: true, shared: 'same' },
        },
        {
          path: '/c.png',
          label: 'C',
          meta: { zeta: 3, gamma: 'yes', shared: 'same' },
        },
      ],
      {
        includePilInfo: false,
        maxDepth: 8,
        maxArray: 80,
      },
    )

    expect(matrix).not.toBeNull()
    expect(matrix?.columns.map((column) => column.label)).toEqual(['A', 'B', 'C'])
    expect(matrix?.rows.map((row) => row.key)).toEqual(['alpha', 'beta', 'gamma', 'zeta'])
    expect(matrix?.summary.missingValues).toBeGreaterThan(0)
  })
})
