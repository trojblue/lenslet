import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FetchError } from '../../lib/fetcher'
import type { ViewsPayload } from '../../lib/types'
import { api } from '../client'
import { refreshSmartFolders, saveSharedFolder, smartFoldersQuery } from '../views'

function folders(...names: string[]): ViewsPayload {
  return {
    version: 1,
    views: names.map(name => ({
      name, id: name, pool: { kind: 'folder', path: '/' },
      view: { sort: { kind: 'builtin', key: 'name', dir: 'asc' }, filters: { and: [] } },
    })),
  }
}

function deferred() {
  let resolve!: (data: ViewsPayload) => void
  const promise = new Promise<ViewsPayload>(done => { resolve = done })
  return { promise, resolve }
}

const key = smartFoldersQuery.queryKey
const client = new QueryClient()
const current = () => client.getQueryData(key)
const mine = folders('mine').views[0]
function observe(data?: ViewsPayload) {
  if (data) client.setQueryData(key, data)
  return new QueryObserver(client, smartFoldersQuery).subscribe(() => {})
}

afterEach(() => {
  client.clear()
  vi.restoreAllMocks()
})

describe('shared smart folders', () => {
  it('retires even the first read on a live update', async () => {
    const first = deferred()
    const read = vi.spyOn(api, 'getViews').mockReturnValueOnce(first.promise).mockResolvedValue(folders('peer'))
    const stop = observe()
    await refreshSmartFolders(client)
    expect(read.mock.calls[0][0]?.aborted).toBe(true)
    first.resolve(folders())
    await first.promise
    expect(current()).toEqual(folders('peer'))
    stop()
  })

  it.each([true, false])('preserves a peer save across a delayed POST (read settled: %s)', async (settled) => {
    const write = deferred()
    const read = deferred()
    const get = vi.spyOn(api, 'getViews').mockReturnValue(read.promise)
    vi.spyOn(api, 'createView').mockReturnValue(write.promise)
    const stop = observe(folders('first'))
    const save = saveSharedFolder(client, mine)
    const sync = refreshSmartFolders(client)
    await vi.waitFor(() => expect(get).toHaveBeenCalledOnce())
    expect(current()).toEqual(folders('first'))
    const latest = folders('first', 'mine', 'peer')
    if (settled) {
      read.resolve(latest)
      await sync
    }
    write.resolve(folders('first', 'mine'))
    await write.promise
    if (!settled) read.resolve(latest)
    await Promise.all([sync, save])
    expect(current()).toEqual(latest)
    expect(get).toHaveBeenCalledOnce()
    stop()
  })

  it('recovers a lost success and reconciles a conflict without another write', async () => {
    vi.spyOn(api, 'getViews').mockResolvedValueOnce(folders('mine')).mockResolvedValue(folders('mine', 'peer'))
    const conflict = new FetchError(409, 'view_conflict', '/views')
    const write = vi.spyOn(api, 'createView').mockRejectedValueOnce(new Error('offline')).mockRejectedValue(conflict)
    const stop = observe(folders())
    await saveSharedFolder(client, mine)
    expect(current()).toEqual(folders('mine'))
    await expect(saveSharedFolder(client, { ...mine, id: 'other', name: 'peer' })).rejects.toBe(conflict)
    expect(current()).toEqual(folders('mine', 'peer'))
    expect(write).toHaveBeenCalledTimes(2)
    stop()
  })

  it('checks a racing snapshot that missed our commit even if the stream disconnected', async () => {
    const write = deferred()
    const read = deferred()
    const latest = folders('peer', 'mine')
    const get = vi.spyOn(api, 'getViews').mockReturnValueOnce(read.promise).mockResolvedValue(latest)
    vi.spyOn(api, 'createView').mockReturnValue(write.promise)
    const stop = observe(folders())
    const save = saveSharedFolder(client, mine)
    const sync = refreshSmartFolders(client)
    await vi.waitFor(() => expect(get).toHaveBeenCalledOnce())
    write.resolve(latest)
    await write.promise
    read.resolve(folders('peer'))
    await Promise.all([save, sync])
    expect(current()).toEqual(latest)
    expect(get).toHaveBeenCalledTimes(2)
    stop()
  })
})
