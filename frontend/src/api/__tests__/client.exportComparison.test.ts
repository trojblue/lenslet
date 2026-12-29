import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../client'
import type { ExportComparisonRequest } from '../../lib/types'
import { mockAbortableFetch } from './browser'

const pair: ExportComparisonRequest = {
  v: 2,
  paths: ['/a.png', '/b.png'],
  embed_metadata: false,
  reverse_order: false,
  output_format: 'png',
  high_quality_gif: false,
}

afterEach(() => vi.restoreAllMocks())

describe('exportComparison api contract', () => {
  it('aborts a comparison request when its selection is superseded', async () => {
    mockAbortableFetch()
    const controller = new AbortController()
    const download = api.exportComparison(pair, { signal: controller.signal })
    controller.abort()
    await expect(download).rejects.toMatchObject({ name: 'AbortError' })
  })

  const cases: { name: string; payload: ExportComparisonRequest }[] = [
    {
      name: 'labeled pair',
      payload: { ...pair, labels: ['Prompt A', 'Prompt B'], embed_metadata: true },
    },
    {
      name: 'reverse order',
      payload: { ...pair, labels: ['A label', 'B label'], reverse_order: true },
    },
    {
      name: 'multi-image GIF',
      payload: {
        ...pair,
        paths: ['/a.png', '/b.png', '/c.png'],
        labels: ['A label', 'B label', 'C label'],
        embed_metadata: true,
        output_format: 'gif',
        high_quality_gif: true,
      },
    },
  ]

  it.each(cases)('posts the $name and returns a blob', async ({ payload }) => {
    const type = 'image/' + payload.output_format
    const source = new Blob([new Uint8Array([1, 2, 3, 4])], { type })
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(source))
    const blob = await api.exportComparison(structuredClone(payload))

    expect(fetch).toHaveBeenCalledOnce()
    const [url, init] = fetch.mock.calls[0]
    expect(String(url)).toContain('/export-comparison')
    expect(init?.method).toBe('POST')
    expect(init?.headers).toMatchObject({ 'Content-Type': 'application/json' })
    expect(init?.body).toBe(JSON.stringify(payload))
    expect(JSON.parse(String(init?.body))).toEqual(payload)
    expect(blob.type).toBe(type)
    expect(blob.size).toBe(source.size)
  })
})
