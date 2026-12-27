import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../../api/client'
import { fileCache, thumbCache } from '../../../lib/blobCache'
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

function deferredColumns() {
  let resolve!: (value: TableSourceColumnsPayload) => void
  const promise = new Promise<TableSourceColumnsPayload>((done) => { resolve = done })
  return { promise, resolve }
}

afterEach(() => vi.restoreAllMocks())

describe('table image column ownership', () => {
  it.each([true, false])('keeps the new source while options arrive (source event=%s)', async (event) => {
    const client = new QueryClient()
    const first = deferredColumns()
    const fresh = deferredColumns()
    const read = vi.fn().mockReturnValueOnce(first.promise).mockReturnValue(fresh.promise)
    const observer = new QueryObserver(client, { queryKey: tableSourceColumnsKey, queryFn: read })
    const unsubscribe = observer.subscribe(() => {})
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
    unsubscribe()
  })

  it('ignores a late first load after another tab switches the image column', async () => {
    const client = new QueryClient()
    const first = deferredColumns()
    const queryFn = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(options('edited'))
    const observer = new QueryObserver(client, { queryKey: tableSourceColumnsKey, queryFn })
    const unsubscribe = observer.subscribe(() => {})
    await refreshTableSourceColumns(client)
    first.resolve(options('original'))
    await first.promise
    expect(queryFn).toHaveBeenCalledTimes(2)
    expect(client.getQueryData(tableSourceColumnsKey)).toEqual(options('edited'))
    unsubscribe()
  })

  it('keeps a newer peer choice when a local switch responds out of order', async () => {
    const client = new QueryClient()
    client.setQueryData(tableSourceColumnsKey, options('original'))
    const response = deferredColumns()
    vi.spyOn(api, 'switchTableSourceColumn').mockReturnValue(response.promise)
    const pending = switchTableSourceColumn(client, 'preview')
    reconcileTableSourceColumn(client, 'edited', 'original')
    response.resolve(options('preview'))
    await pending
    expect(client.getQueryData(tableSourceColumnsKey)).toEqual(options('edited'))
  })

  it('keeps the switch pending until the source event refresh has settled', async () => {
    const client = new QueryClient()
    client.setQueryData(tableSourceColumnsKey, options('original'))
    const write = deferredColumns()
    const read = deferredColumns()
    vi.spyOn(api, 'switchTableSourceColumn').mockReturnValue(write.promise)
    const queryFn = vi.fn(() => read.promise)
    const observer = new QueryObserver(client, { queryKey: tableSourceColumnsKey, queryFn, staleTime: Infinity })
    const unsubscribe = observer.subscribe(() => {})

    const settled = switchTableSourceColumn(client, 'preview').then(() =>
      client.getQueryData<TableSourceColumnsPayload>(tableSourceColumnsKey)?.current)
    const refresh = observer.refetch()
    write.resolve(options('preview'))
    await write.promise
    read.resolve(options('edited'))
    await refresh

    expect(await settled).toBe('edited')
    expect(queryFn).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  it('retires a picker refresh started before the local switch', async () => {
    const client = new QueryClient()
    client.setQueryData(tableSourceColumnsKey, options('original'))
    const pending = deferredColumns()
    const observer = new QueryObserver(client, { queryKey: tableSourceColumnsKey, queryFn: () => pending.promise })
    const unsubscribe = observer.subscribe(() => {})
    vi.spyOn(api, 'switchTableSourceColumn').mockResolvedValue(options('edited'))
    await switchTableSourceColumn(client, 'edited')
    pending.resolve(options('original'))
    await pending.promise
    expect(client.getQueryData(tableSourceColumnsKey)).toEqual(options('edited'))
    unsubscribe()
  })

  it('accepts a return to the boot column when the intervening health request was superseded', () => {
    const client = new QueryClient()
    reconcileTableSourceColumn(client, 'original', 'original')
    expect(client.getQueryState(tableSourceColumnsKey)).toBeUndefined()
    client.setQueryData(tableSourceColumnsKey, options('edited'))
    reconcileTableSourceColumn(client, 'original', 'original')
    const columns = client.getQueryData<TableSourceColumnsPayload>(tableSourceColumnsKey)
    expect(columns?.current).toBe('original')
    expect(columns?.columns.filter((option) => option.selected).map((option) => option.name)).toEqual(['original'])
  })

  it('checks the committed selection once when a switch reply is lost', async () => {
    const client = new QueryClient()
    client.setQueryData(tableSourceColumnsKey, options('original'))
    const read = vi.fn().mockResolvedValue(options('edited'))
    const write = vi.spyOn(api, 'switchTableSourceColumn').mockRejectedValue(new TypeError('Offline'))
    const observer = new QueryObserver(client, { queryKey: tableSourceColumnsKey, queryFn: read, staleTime: Infinity })
    const unsubscribe = observer.subscribe(() => {})
    await switchTableSourceColumn(client, 'edited')
    expect(read).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledTimes(1)
    expect(client.getQueryData(tableSourceColumnsKey)).toEqual(options('edited'))
    unsubscribe()
  })

  it('retires the old images and queries while retaining settings and saved views', () => {
    const client = new QueryClient()
    const columns = options('edited')
    client.setQueryData(tableSourceColumnsKey, columns)
    client.setQueryData(['smart-folders'], ['keepers'])
    client.setQueryData(['folder-query', '/'], ['original.jpg'])
    client.setQueryData(['folder-fields', '/'], ['original'])
    client.setQueryData(['item-detail', '/same.jpg'], { path: '/same.jpg' })
    fileCache.set('/same.jpg', new Blob(['original']))
    thumbCache.set('/same.jpg', new Blob(['thumb']))
    retireTableSource(client)
    expect(fileCache.has('/same.jpg')).toBe(false)
    expect(thumbCache.has('/same.jpg')).toBe(false)
    expect(client.getQueryData(['folder-query', '/'])).toBeUndefined()
    expect(client.getQueryData(['folder-fields', '/'])).toBeUndefined()
    expect(client.getQueryData(['item-detail', '/same.jpg'])).toBeUndefined()
    expect(client.getQueryData(tableSourceColumnsKey)).toEqual(columns)
    expect(client.getQueryData(['smart-folders'])).toEqual(['keepers'])
  })
})
