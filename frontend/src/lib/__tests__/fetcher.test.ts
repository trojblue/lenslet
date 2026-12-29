import { afterEach, describe, expect, it, vi } from 'vitest'
import { FetchError, fetchBlob, fetchJSON, retryImageRead } from '../fetcher'
import {
  bindWorkspace, confirmImageColumn, rejectedImageColumn, setImagePublication, subscribeColumnRejection,
} from '../workspace'

afterEach(() => {
  vi.unstubAllGlobals()
})

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

async function expectFetchError(promise: Promise<unknown>): Promise<FetchError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(FetchError)
    return error as FetchError
  }
  throw new Error('expected fetch to fail')
}

describe('fetcher error messages', () => {
  it('discards retired responses even when the body reader ignores cancellation', async () => {
    const changed = vi.fn()
    const unbind = bindWorkspace('photos', 'http://gallery.test', changed)
    vi.stubGlobal('window', { location: new URL('http://gallery.test') })
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({ notes: 'stale' }, 200))
      .mockResolvedValueOnce(new Response('stale image'))
      .mockResolvedValueOnce(jsonResponse({ error: 'workspace_changed' }, 409)))
    try {
      for (const load of [() => fetchJSON('/item'), () => fetchBlob('/file'), () => fetchBlob('/thumb')]) {
        const request = load()
        request.abort()
        await expect(request.promise).rejects.toMatchObject({ name: 'AbortError' })
      }
      expect(changed).not.toHaveBeenCalled()
    } finally {
      unbind()
    }
  })

  it('keeps a failed read distinct from a rejected write or an intentional empty response', async () => {
    const rejected = new Response(null, { status: 403 })
    vi.spyOn(rejected, 'text').mockRejectedValue(new TypeError('Connection lost'))
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response('{"notes":'))
      .mockResolvedValueOnce(rejected)
      .mockResolvedValueOnce(new Response(null, { status: 204 })))

    await expect(fetchJSON('/item').promise).rejects.toThrow('The server sent an invalid response.')
    await expect(fetchJSON('/item', { method: 'PATCH' }).promise).rejects.toMatchObject({ status: 403 })
    await expect(fetchJSON('/folders/query').promise).resolves.toBeNull()
  })

  it.each([
    [503, null, 'Try again in a moment.'],
    [503, '<html>Proxy failed for /private/photo.jpg</html>', 'Try again in a moment.'],
    [503, { detail: ' ' }, 'Try again in a moment.'],
    [503, { detail: 'Storage is offline.' }, 'Storage is offline.'],
    [403, 'No access to /private/photo.jpg', 'You don’t have permission.'],
    [500, { path: '/private/photo.jpg' }, 'The server could not complete the request.'],
  ] as const)('keeps diagnostics out of displayed errors for %i with %j', async (status, body, message) => {
    const url = '/file?path=%2Fprivate%2Fphoto.jpg'
    vi.stubGlobal('fetch', vi.fn(async () => typeof body === 'string' || body === null
      ? new Response(body, { status })
      : jsonResponse(body, status)))

    const error = await expectFetchError(fetchBlob(url).promise)

    expect(error).toMatchObject({ status, url, body, message })
  })

  it('uses FastAPI string detail for JSON failures', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ detail: 'file not found' }, 404)))

    const error = await expectFetchError(fetchJSON('/item').promise)

    expect(error.message).toBe('file not found')
    expect(error.body).toEqual({ detail: 'file not found' })
  })

  it('summarizes FastAPI validation detail arrays', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(
          {
            detail: [
              { loc: ['body', 'query', 'path'], msg: 'Field required', type: 'missing' },
              { loc: ['body', 'top_k'], msg: 'Input should be greater than 0', type: 'greater_than' },
            ],
          },
          422
        )
      )
    )

    const error = await expectFetchError(fetchJSON('/embeddings/search').promise)

    expect(error.message).toBe(
      'validation failed: body.query.path: Field required; body.top_k: Input should be greater than 0'
    )
  })

  it('parses JSON error envelopes for blob failures', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: 'export_failed', message: 'too many paths' }, 400))
    )

    const error = await expectFetchError(fetchBlob('/export-comparison').promise)

    expect(error.message).toBe('export_failed: too many paths')
    expect(error.body).toEqual({ error: 'export_failed', message: 'too many paths' })
  })
})

describe('workspace preconditions', () => {
  it('stops stale image reads while preserving the retry budget for other conflicts', () => {
    const retry = retryImageRead(2)
    const conflict = (detail: string) => new FetchError(409, detail, '/folders/query', { detail })
    expect(retry(0, conflict('image_column_changed'))).toBe(false)
    expect(retry(1, conflict('analysis_superseded'))).toBe(true)
    expect(retry(2, conflict('analysis_superseded'))).toBe(false)
  })

  it('ends missing item reads immediately and retries transient failures', () => {
    const retry = retryImageRead(2)
    const read = (status: number) => retry(0, new FetchError(status, 'Read failed', '/item/detail'))
    expect([400, 403, 404, 422].some(read)).toBe(false)
    expect([408, 429, 500, 503].every(read)).toBe(true)
    expect(retry(1, new TypeError('Network unavailable'))).toBe(true)
  })

  it('blocks only the still-current rejected column, once per conflict', async () => {
    vi.stubGlobal('window', { location: new URL('http://gallery.test') })
    const conflict = () => jsonResponse({ detail: 'image_column_changed' }, 409)
    const read = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => conflict())
    vi.stubGlobal('fetch', read)
    const change = vi.fn()
    const unsubscribe = subscribeColumnRejection(change)
    let column = 'original'
    const unbind = bindWorkspace('gallery', 'http://gallery.test', vi.fn(), () => column)
    try {
      const retired = fetchBlob('/file').promise
      column = 'replacement'
      await expectFetchError(retired)
      await expectFetchError(fetchBlob('https://images.test/file').promise)
      await expectFetchError(fetchJSON('/item').promise)
      read.mockResolvedValueOnce(jsonResponse({ detail: 'unrelated' }, 409))
      await expectFetchError(fetchBlob('/file').promise)
      expect(rejectedImageColumn()).toBeNull()
      expect(change).not.toHaveBeenCalled()
      await expectFetchError(fetchJSON('/item', { scope: 'image-column' }).promise)
      await expectFetchError(fetchBlob('/file').promise)
      expect(rejectedImageColumn()).toBe('replacement')
      expect(change).toHaveBeenCalledOnce()
      expect(confirmImageColumn('original')).toBe(false)
      expect(confirmImageColumn('replacement')).toBe(true)
      expect(rejectedImageColumn()).toBeNull()
      expect(change).toHaveBeenCalledTimes(2)
    } finally {
      unsubscribe()
      unbind()
    }
  })

  it('ignores delayed rejections after the same image column is published again', async () => {
    vi.stubGlobal('window', { location: new URL('http://gallery.test') })
    const send = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => (
      jsonResponse({ detail: 'image_column_changed' }, 409)
    ))
    vi.stubGlobal('fetch', send)
    const unbind = bindWorkspace('gallery', 'http://gallery.test', vi.fn(), () => 'same', 'first')
    const item = (method: string, headers?: HeadersInit) => expectFetchError(
      fetchJSON('/item', { method, scope: 'image-column', headers }).promise,
    )
    try {
      const early = [item('GET'), item('PATCH')]
      setImagePublication('returned')
      const retry = item('PATCH', { 'X-Lenslet-Image-Publication': 'first' })
      await Promise.all([...early, retry])
      expect(rejectedImageColumn()).toBeNull()
      await item('PUT')
      expect(rejectedImageColumn()).toBe('same')
      const publications = send.mock.calls.map(([, request]) => (
        new Headers(request?.headers).get('X-Lenslet-Image-Publication')
      ))
      expect(publications).toEqual([null, 'first', 'first', 'returned'])
    } finally {
      unbind()
    }
  })

  it('checks only media and explicit image-column reads on this workspace’s origin', async () => {
    vi.stubGlobal('window', { location: new URL('http://gallery.test') })
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => jsonResponse({}, 200))
    vi.stubGlobal('fetch', fetch)
    let column: string | null = 'original'
    const unbind = bindWorkspace('gallery', 'http://gallery.test', vi.fn(), () => column)
    try {
      await fetchBlob('/file', { headers: { 'X-Lenslet-Prefetch': 'viewer' } }).promise
      await fetchJSON('/folders').promise
      await fetchJSON('/folders', { scope: 'image-column' }).promise
      await fetchBlob('https://images.test/file').promise
      column = 'replacement'
      await fetchBlob('/export-comparison', { method: 'POST' }).promise
      column = null
      await fetchBlob('/thumb').promise
      const sent = fetch.mock.calls.map(([, request]) => new Headers(request?.headers))
      expect(sent[0].get('X-Lenslet-Prefetch')).toBe('viewer')
      expect(sent.map(headers => headers.get('X-Lenslet-Image-Column')))
        .toEqual(['original', null, 'original', null, 'replacement', null])
    } finally {
      unbind()
    }
  })

  it('keeps headers, scopes only API traffic and stops retries on a workspace change', async () => {
    vi.stubGlobal('window', { location: new URL('http://gallery.test') })
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: 'ranking_changed' }, 409))
      .mockResolvedValueOnce(new Response('image'))
      .mockResolvedValueOnce(jsonResponse({ error: 'workspace_changed' }, 409))
    vi.stubGlobal('fetch', fetch)
    const changed = vi.fn()
    const unbind = bindWorkspace('original', 'http://gallery.test', changed)
    try {
      await expectFetchError(fetchJSON('/rank/save', { method: 'POST', headers: { 'Content-Type': 'application/json' } }).promise)
      const headers = new Headers(fetch.mock.calls[0][1]?.headers)
      expect(headers.get('Content-Type')).toBe('application/json')
      expect(headers.get('X-Lenslet-Workspace')).toBe('original')
      await fetchBlob('https://images.test/file').promise
      expect(fetch.mock.calls[1][1]?.headers).toBeUndefined()
      expect(changed).not.toHaveBeenCalled()
      await expectFetchError(fetchBlob('/file').promise)
      expect(changed).toHaveBeenCalledOnce()
      await expect(fetchJSON('/item', { method: 'PATCH' }).promise).rejects.toMatchObject({ name: 'AbortError' })
      expect(fetch).toHaveBeenCalledTimes(3)
    } finally {
      unbind()
    }
  })
})
