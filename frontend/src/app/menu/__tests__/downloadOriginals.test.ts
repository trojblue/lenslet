import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../../api/client'
import * as files from '../../../lib/download'
import { FetchError } from '../../../lib/fetcher'
import { bindWorkspace } from '../../../lib/workspace'
import * as history from '../../routing/workspaceHistory'
import { buildMenuItems } from '../AppContextMenuItems'
import { downloadOriginals } from '../menuExports'

const items = [{ path: '/A/été.jpg' }, { path: '/B/同名.jpg' }, { path: '/C/同名.jpg' }]
const archive = new Blob(['archive'], { type: 'application/zip' })
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('original image downloads', () => {
  it('keeps the pending command in place and prevents duplicate actions', () => {
    const actions = buildMenuItems({
      ctx: { kind: 'grid', anchor: { x: 0, y: 0 }, payload: { paths: items.map(item => item.path) } },
      canFindSimilar: false, refreshEnabled: false, selectionReady: true, pending: 'download', run: vi.fn(),
    })
    expect(actions[0]).toMatchObject({ label: 'Downloading…', pending: true })
    expect(actions.every(item => item.disabled)).toBe(true)
  })

  it('still saves a single original by its displayed filename', async () => {
    const save = vi.spyOn(files, 'downloadBlob').mockImplementation(() => {})
    const photo = new Blob(['photo'])
    const read = vi.spyOn(api, 'getFile').mockResolvedValue(photo)
    const { signal } = new AbortController()
    await downloadOriginals(items.slice(0, 1), signal)
    expect(read).toHaveBeenCalledExactlyOnceWith(items[0].path, signal)
    expect(save).toHaveBeenCalledExactlyOnceWith(photo, 'été.jpg')
  })

  it('requests just the ordered logical paths with workspace and column guards, then saves one ZIP', async () => {
    const origin = 'http://localhost'
    vi.stubGlobal('window', { location: { href: origin, origin, hostname: 'localhost' } })
    const unbind = bindWorkspace('collection', origin, vi.fn(), () => 'column')
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(archive))
    const save = vi.spyOn(files, 'downloadBlob').mockImplementation(() => {})
    const selection = items.map(item => ({ ...item, source: 'private' })).reverse()
    try {
      await downloadOriginals(selection, new AbortController().signal)
      expect(fetch).toHaveBeenCalledOnce()
      const [url, request] = fetch.mock.calls[0]
      expect(url).toBe('/file/archive')
      expect(request?.method).toBe('POST')
      expect(JSON.parse(String(request?.body))).toEqual({ paths: selection.map(item => item.path) })
      const headers = new Headers(request?.headers)
      expect(headers.get('X-Lenslet-Workspace')).toBe('collection')
      expect(headers.get('X-Lenslet-Image-Column')).toBe('column')
      expect(save).toHaveBeenCalledExactlyOnceWith(expect.any(Blob), 'lenslet-originals.zip')
      expect(await save.mock.calls[0][0].text()).toBe('archive')
    } finally {
      unbind()
    }
  })

  it.each(['dismissal', 'column'])('discards a late response after %s', async cause => {
    const column = vi.spyOn(history, 'currentImageColumnId').mockReturnValue('a')
    const save = vi.spyOn(files, 'downloadBlob').mockImplementation(() => {})
    const controller = new AbortController()
    const read = vi.spyOn(api, 'getOriginalsArchive').mockImplementationOnce(async () => {
      if (cause === 'column') column.mockReturnValue('b')
      else controller.abort()
      return archive
    })
    const result = await downloadOriginals(items, controller.signal)
    if (cause === 'column') expect(result?.columnChanged).toBe(true)
    expect(read).toHaveBeenCalledExactlyOnceWith(items.map(item => item.path), controller.signal)
    expect(save).not.toHaveBeenCalled()
  })

  it('aborts the archive request when dismissed', async () => {
    const save = vi.spyOn(files, 'downloadBlob').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      }))
    const controller = new AbortController()
    const pending = downloadOriginals(items, controller.signal)
    controller.abort()
    expect((await pending)?.failure).toMatchObject({ name: 'AbortError' })
    expect(save).not.toHaveBeenCalled()
  })

  it.each([404, 409, 413])('rejects the entire selection after a %i response', async status => {
    const save = vi.spyOn(files, 'downloadBlob').mockImplementation(() => {})
    const failure = new FetchError(status, 'failed', '/file/archive', { detail: 'image_column_changed' })
    const read = vi.spyOn(api, 'getOriginalsArchive').mockRejectedValue(failure)
    expect(await downloadOriginals(items, new AbortController().signal))
      .toEqual({ columnChanged: status === 409, failure })
    expect(read).toHaveBeenCalledOnce()
    expect(save).not.toHaveBeenCalled()
  })

  it('does not save a successful non-archive response', async () => {
    const save = vi.spyOn(files, 'downloadBlob').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('<html>offline</html>'))
    expect((await downloadOriginals(items, new AbortController().signal))?.failure).toBeInstanceOf(Error)
    expect(save).not.toHaveBeenCalled()
  })
})
