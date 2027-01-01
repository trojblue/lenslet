import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { deferred } from '../../../lib/__tests__/fixtures'
import { api, subscribeHealthRefresh } from '../../../api/client'
import { fileCache, previewCache, thumbCache } from '../../../lib/blobCache'
import { FetchError } from '../../../lib/fetcher'
import { bindWorkspace } from '../../../lib/workspace'
import type { TableSourceColumnsPayload } from '../../../lib/types'
import {
  reconcileTableSourceColumn,
  refreshTableSourceColumns,
  retireTableSource,
  switchTableSourceColumn,
  tableSourceColumnsKey,
} from '../useTableSourceColumns'

function options(current: string): TableSourceColumnsPayload {
  return {
    enabled: true,
    current,
    columns: ['original', 'preview', 'edited'].map((name) => ({
      name, selected: name === current, sample_total: 1, sample_loadable: 1, sample_usable: 1,
    })),
  }
}

let client: QueryClient
beforeEach(() => { client = new QueryClient() })
afterEach(() => vi.restoreAllMocks())

function observeColumns(queryFn: () => Promise<TableSourceColumnsPayload>, staleTime = 0) {
  const observer = new QueryObserver(client, { queryKey: tableSourceColumnsKey, queryFn, staleTime })
  onTestFinished(observer.subscribe(() => {}))
  return observer
}

describe('table image column ownership', () => {
  it('uses a fresh health report after restart when the picker has never loaded', () => {
    onTestFinished(bindWorkspace('gallery', 'http://gallery.test', vi.fn(), {
      source_column_id: 'stable', source_publication: 'first',
    }))
    reconcileTableSourceColumn(client, 'original', 'original', 'stable', 'first')
    expect(client.getQueryData(tableSourceColumnsKey)).toBeUndefined()
    reconcileTableSourceColumn(client, 'original', 'original', 'stable', 'next')
    expect(client.getQueryData(tableSourceColumnsKey)).toMatchObject({
      current: 'original', source_column_id: 'stable', source_publication: 'next', columns: [],
    })
  })

  it('updates the publication on restart without changing the selected column or its options', () => {
    const previous = { ...options('original'), source_column_id: 'stable', source_publication: 'first' }
    client.setQueryData(tableSourceColumnsKey, previous)
    reconcileTableSourceColumn(client, 'original', 'original', 'stable', 'next')
    expect(client.getQueryData(tableSourceColumnsKey)).toEqual({ ...previous, source_publication: 'next' })
  })

  it.each([true, false])('keeps the new source while options arrive (source event=%s)', async (event) => {
    const first = deferred<TableSourceColumnsPayload>()
    const fresh = deferred<TableSourceColumnsPayload>()
    const read = vi.fn().mockReturnValueOnce(first.promise).mockReturnValue(fresh.promise)
    observeColumns(read)
    const refresh = event ? refreshTableSourceColumns(client) : undefined
    if (event) await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))

    reconcileTableSourceColumn(client, 'edited', 'original', '315741d77a65f8e6')
    expect(client.getQueryState(tableSourceColumnsKey)).toMatchObject({
      data: { current: 'edited', source_column_id: '315741d77a65f8e6' }, fetchStatus: 'fetching',
    })
    fresh.resolve(options('edited'))
    await refresh
    first.resolve(options('original'))
    await vi.waitFor(() => expect(client.getQueryData(tableSourceColumnsKey)).toEqual(options('edited')))
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('ignores a late first load after another tab switches the image column', async () => {
    const first = deferred<TableSourceColumnsPayload>()
    const queryFn = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(options('edited'))
    observeColumns(queryFn)
    await refreshTableSourceColumns(client)
    first.resolve(options('original'))
    await first.promise
    expect(queryFn).toHaveBeenCalledTimes(2)
    expect(client.getQueryData(tableSourceColumnsKey)).toEqual(options('edited'))
  })

  it('keeps a newer peer choice when a local switch responds out of order', async () => {
    client.setQueryData(tableSourceColumnsKey, options('original'))
    const response = deferred<TableSourceColumnsPayload>()
    vi.spyOn(api, 'switchTableSourceColumn').mockReturnValue(response.promise)
    const pending = switchTableSourceColumn(client, 'preview')
    reconcileTableSourceColumn(client, 'edited', 'original')
    response.resolve(options('preview'))
    await pending
    expect(client.getQueryData(tableSourceColumnsKey)).toEqual(options('edited'))
  })

  it('keeps the switch pending until the source event refresh has settled', async () => {
    client.setQueryData(tableSourceColumnsKey, options('original'))
    const write = deferred<TableSourceColumnsPayload>()
    const read = deferred<TableSourceColumnsPayload>()
    vi.spyOn(api, 'switchTableSourceColumn').mockReturnValue(write.promise)
    const queryFn = vi.fn(() => read.promise)
    const observer = observeColumns(queryFn, Infinity)

    const settled = switchTableSourceColumn(client, 'preview').then(() =>
      client.getQueryData<TableSourceColumnsPayload>(tableSourceColumnsKey)?.current)
    const refresh = observer.refetch()
    write.resolve(options('preview'))
    await write.promise
    read.resolve(options('edited'))
    await refresh

    expect(await settled).toBe('edited')
    expect(queryFn).toHaveBeenCalledTimes(1)
  })

  it('retires a picker refresh started before the local switch', async () => {
    client.setQueryData(tableSourceColumnsKey, options('original'))
    const pending = deferred<TableSourceColumnsPayload>()
    observeColumns(() => pending.promise)
    vi.spyOn(api, 'switchTableSourceColumn').mockResolvedValue(options('edited'))
    await switchTableSourceColumn(client, 'edited')
    pending.resolve(options('original'))
    await pending.promise
    expect(client.getQueryData(tableSourceColumnsKey)).toEqual(options('edited'))
  })

  it('accepts a return to the boot column when the intervening health request was superseded', () => {
    reconcileTableSourceColumn(client, 'original', 'original')
    expect(client.getQueryState(tableSourceColumnsKey)).toBeUndefined()
    client.setQueryData(tableSourceColumnsKey, options('edited'))
    reconcileTableSourceColumn(client, 'original', 'original')
    const columns = client.getQueryData<TableSourceColumnsPayload>(tableSourceColumnsKey)
    expect(columns?.current).toBe('original')
    expect(columns?.columns.filter((option) => option.selected).map((option) => option.name)).toEqual(['original'])
  })

  it('rechecks access after a denial without retrying or discarding the active column', async () => {
    client.setQueryData(tableSourceColumnsKey, options('original'))
    const denied = new FetchError(403, 'Access denied', '/table/source-column')
    const write = vi.spyOn(api, 'switchTableSourceColumn').mockRejectedValue(denied)
    const refresh = vi.fn()
    onTestFinished(subscribeHealthRefresh(refresh))
    await expect(switchTableSourceColumn(client, 'edited')).rejects.toBe(denied)
    expect(write).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(client.getQueryData(tableSourceColumnsKey)).toEqual(options('original'))
  })

  it('checks the committed selection once when a switch reply is lost', async () => {
    client.setQueryData(tableSourceColumnsKey, options('original'))
    const read = vi.fn().mockResolvedValue(options('edited'))
    const write = vi.spyOn(api, 'switchTableSourceColumn').mockRejectedValue(new TypeError('Offline'))
    observeColumns(read, Infinity)
    await switchTableSourceColumn(client, 'edited')
    expect(read).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledTimes(1)
    expect(client.getQueryData(tableSourceColumnsKey)).toEqual(options('edited'))
  })

  it('retires the old images and queries while retaining settings and saved views', () => {
    const columns = options('edited')
    client.setQueryData(tableSourceColumnsKey, columns)
    client.setQueryData(['smart-folders'], ['keepers'])
    client.setQueryData(['folder-query', '/'], ['original.jpg'])
    client.setQueryData(['folder-fields', '/'], ['original'])
    client.setQueryData(['item-detail', '/same.jpg'], { path: '/same.jpg' })
    fileCache.set('/same.jpg', new Blob(['original']))
    previewCache.set('/same.jpg', new Blob(['preview']))
    thumbCache.set('/same.jpg', new Blob(['thumb']))
    retireTableSource(client)
    expect(fileCache.has('/same.jpg')).toBe(false)
    expect(previewCache.has('/same.jpg')).toBe(false)
    expect(thumbCache.has('/same.jpg')).toBe(false)
    expect(client.getQueryData(['folder-query', '/'])).toBeUndefined()
    expect(client.getQueryData(['folder-fields', '/'])).toBeUndefined()
    expect(client.getQueryData(['item-detail', '/same.jpg'])).toBeUndefined()
    expect(client.getQueryData(tableSourceColumnsKey)).toEqual(columns)
    expect(client.getQueryData(['smart-folders'])).toEqual(['keepers'])
  })
})
