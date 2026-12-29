import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindWorkspace } from '../../../lib/workspace'
import { writeCompareEntry } from '../compareHistory'
import { readGalleryRoute, replaceHash, replaceImageHash, viewerMatchesPreviousGallery, writeImageHash } from '../hash'
import { withSimilarityRoute } from '../similarity'
import { INVALID_SORT_ORDER, buildGalleryLink, buildViewLink, readSharedViewStateFromCurrentUrl } from '../viewStateUrl'
import { bindWorkspaceHistory, hasColumnMismatch, resetHistoryForImageColumn, writeHistoryEntry } from '../workspaceHistory'

const active = '336c89068390ca4c'
const other = '7db01d0ce71527dd'
const origin = 'https://example.test'
const filtered = `?filters=${encodeURIComponent(JSON.stringify({ and: [{ widthCompare: { op: '<=', value: 1100 } }] }))}`
const similar = withSimilarityRoute('', {
  folder: '/Paris', path: '/Paris/a', embedding: 'visual', limit: 10, minimum: null,
})
const cleanup: Array<() => void> = []

function open(url: string, columnId: string | null = active, initial: object | null = null) {
  const location = new URL(url, origin)
  const events = new EventTarget()
  const history = {
    state: initial,
    replaceState(state: object, _: string, href?: string) {
      this.state = state
      if (href) location.href = new URL(href, location).href
    },
    pushState(state: object, title: string, href?: string) { this.replaceState(state, title, href) },
  }
  vi.stubGlobal('window', Object.assign(events, { location, history }))
  const release = bindWorkspace('table', origin, vi.fn())
  const unbindHistory = bindWorkspaceHistory('table', columnId)
  cleanup.push(unbindHistory, release)
  return { location, history, events }
}

afterEach(() => {
  cleanup.splice(0).forEach(dispose => dispose())
  vi.unstubAllGlobals()
})

describe('image column identity', () => {
  it('keeps all terms in a managed viewer and detects a change confined to the last one', () => {
    const fields = ['metric:asc:blur', 'builtin:rating:desc', 'metric:desc:quality']
    const search = new URLSearchParams(fields.map(field => ['sort', field]))
    const { location } = open(`/gallery?${search}#/Paris`)
    writeImageHash('/Paris/Day/first.jpg', '/Paris')
    replaceImageHash('/Paris/Day/next.jpg')
    expect(viewerMatchesPreviousGallery()).toBe(true)
    const copy = new URL(buildGalleryLink(location.href, '/Paris/Day/next.jpg', 'image'))
    expect(copy.searchParams.getAll('sort')).toEqual(fields)
    expect(copy.searchParams.get('column')).toBe(active)
    expect(copy.hash).toBe('#!1/Paris/Day/next.jpg')
    location.search = location.search.replace('desc%3Aquality', 'asc%3Aquality')
    expect(viewerMatchesPreviousGallery()).toBe(false)
  })

  it('restores a private order only in its own entry and never copies a partial order', () => {
    const { location } = open('/gallery#/Paris')
    const sort = {
      kind: 'builtin', key: 'rating', dir: 'asc',
      thenBy: [{ kind: 'metric', key: '/private/key', dir: 'desc' }],
    }
    const localView = { search: '', viewState: { sort, filters: { and: [] } } }
    writeHistoryEntry({ localView }, true)
    expect(readSharedViewStateFromCurrentUrl().viewState.sort).toEqual(sort)
    writeImageHash('/Paris/a.jpg', '/Paris')
    expect(readSharedViewStateFromCurrentUrl().viewState.sort).toEqual(sort)
    expect(new URL(buildGalleryLink(location.href, '/Paris/a.jpg', 'image')).search).toBe(`?column=${active}`)
    location.search = '?sort=builtin:name:desc'
    expect(readSharedViewStateFromCurrentUrl().viewState.sort).toEqual({ kind: 'builtin', key: 'name', dir: 'desc' })
  })

  it('flags a broken private order instead of quietly reverting to the default', () => {
    const search = '?q=Paris'
    open('/gallery' + search + '#/Paris')
    const sort = { kind: 'metric', key: '/private/key', dir: 'asc', thenBy: [] }
    writeHistoryEntry({ localView: { search, viewState: { sort } } }, true)
    expect(readSharedViewStateFromCurrentUrl().unsupportedMetricIntent).toBe(INVALID_SORT_ORDER)
  })

  it('advances a pasted viewer through direct children and nested folders in the same branch', () => {
    const { location } = open(`/gallery?column=${active}#!1/Run/Day/first.jpg`)
    replaceImageHash('/Run/second.jpg')
    expect(location.hash).toBe('#!/Run/second.jpg')
    replaceImageHash('/Run/Night/third.jpg')
    expect(location.hash).toBe('#!1/Run/Night/third.jpg')
    expect(readGalleryRoute()).toEqual({ folderTarget: '/Run', imageTarget: '/Run/Night/third.jpg', directViewer: true })
    expect(location.searchParams.get('column')).toBe(active)
  })

  it('discards a retired image and query while keeping its review folder', () => {
    const { location } = open(`/gallery?q=test&column=${other}#!1/Paris/Day/a`)
    expect(hasColumnMismatch()).toBe(true)
    expect(location.href).toBe(`${origin}/gallery#/Paris`)
  })

  it('ignores a stale history scope when the image address belongs to another gallery', () => {
    const { history } = open('/gallery#/Paris')
    writeImageHash('/Paris/a', '/Paris')
    history.replaceState(history.state!, '', '#!1/Rome/Day/b')
    expect(readGalleryRoute()).toEqual({ folderTarget: '/Rome', imageTarget: '/Rome/Day/b', directViewer: true })
    expect(viewerMatchesPreviousGallery()).toBe(false)
  })

  it('keeps peer reviews out of the shared ordered gallery, including after Next', () => {
    const { location } = open('/gallery#/')
    const paths = ['/Paris/a', '/Rome/b']
    writeImageHash(paths[0], '/', { paths, selection: [] })
    expect(location.hash).toBe('#!/Paris/a')
    replaceImageHash(paths[1])
    expect(location.hash).toBe('#!/Rome/b')
    expect(readGalleryRoute().folderTarget).toBe('/')
  })

  it('keeps image URLs scoped and simple folder and tool links clean', () => {
    const { location } = open('/gallery?tool=metrics&column=secret#/Paris')
    expect(location.search).toBe('?tool=metrics')
    writeImageHash('/Paris/été.jpg', '/Paris')
    expect(location.search).toBe(`?tool=metrics&column=${active}`)
    const copied = buildGalleryLink(location.href, '/Paris/été.jpg', 'image')
    expect(copied).toBe(`${origin}/gallery?column=${active}#!/Paris/%C3%A9t%C3%A9.jpg`)
    expect(buildGalleryLink(location.href, '/Paris', 'folder')).toBe(`${origin}/gallery#/Paris`)
    replaceHash('/Paris')
    expect(location.search).toBe('?tool=metrics')
  })

  it('keeps ordinary folders and single-column tables clean', () => {
    const { location } = open('/gallery#/Paris', null)
    writeImageHash('/Paris/a', '/Paris')
    expect(location.href).toBe(`${origin}/gallery#!/Paris/a`)
    expect(buildGalleryLink(location.href, '/Paris/a', 'image')).toBe(location.href)
    const ordered = `${origin}/gallery?sort=builtin%3Arow%3Aasc#/Paris`
    expect(buildGalleryLink(ordered, '/Paris', 'folder')).toBe(ordered)
  })

  it('binds ordered folders and shared results to the same column without sharing private searches', () => {
    const { location } = open(`/gallery${similar}#/Paris`)
    const view = {
      viewState: { sort: { kind: 'builtin', key: 'name', dir: 'asc' } as const, filters: { and: [] } },
      query: 'night', randomSeed: 1, similarityActive: true,
    }
    const link = buildViewLink(location.href, '/Paris', view)
    if (!link) throw new Error('Expected a shareable view')
    expect(link).toContain(`&column=${active}#/Paris`)
    expect(link).toContain('similar=')
    expect(buildViewLink(location.href, '/Paris', { ...view, query: 'token=private' })).toBeNull()
    expect(buildViewLink(location.href, '/Paris', { ...view, similarityActive: false, query: '' }))
      .toBe(`${origin}/gallery?sort=builtin%3Aname%3Aasc&column=${active}#/Paris`)
    expect(buildGalleryLink(link, '/Paris', 'folder'))
      .toBe(`${origin}/gallery?sort=builtin%3Aname%3Aasc&column=${active}#/Paris`)
  })

  it('warns on a copied order from another column but leaves a bare folder portable', () => {
    const { location, history, events } = open('/gallery?q=night#/Paris')
    expect(buildGalleryLink(location.href, '/Paris', 'folder')).toBe(`${origin}/gallery#/Paris`)
    const address = `${origin}/gallery?q=night&sort=builtin:row:asc&column=${other}#/Paris`
    const ordered = buildGalleryLink(address, '/Paris', 'folder')
    expect(ordered).toBe(`${origin}/gallery?sort=builtin%3Arow%3Aasc&column=${active}#/Paris`)
    resetHistoryForImageColumn(other)
    history.replaceState({}, '', ordered)
    events.dispatchEvent(new Event('popstate'))
    expect(hasColumnMismatch()).toBe(true)
    expect(location.href).toBe(`${origin}/gallery#/Paris`)
  })

  it.each(['?q=night', filtered, '?sort=builtin%3Aname%3Aasc', similar])(
    'guards live and pasted views before restoring %s',
    search => {
      const { location, events, history } = open('/gallery#/Paris')
      writeHistoryEntry({}, false, `/gallery${search}#/Paris`)
      expect(location.searchParams.get('column')).toBe(active)
      const copied = location.href
      writeHistoryEntry({}, false, '/gallery?tool=metrics#/Paris')
      expect(location.searchParams.has('column')).toBe(false)
      resetHistoryForImageColumn(other)
      history.replaceState({}, '', copied)
      events.dispatchEvent(new Event('popstate'))
      expect(hasColumnMismatch()).toBe(true)
      expect(location.href).toBe(`${origin}/gallery#/Paris`)
    },
  )

  it.each(['private', 'invalid'])('leaves the %s similarity notice to the similarity router', marker => {
    const { location } = open(`/gallery?similar=${marker}#/Paris`)
    expect(hasColumnMismatch()).toBe(false)
    expect(location.search).toBe(`?similar=${marker}`)
  })

  it.each(['', `?column=${active}`])('opens and identifies a matching direct link (%s)', search => {
    const { location } = open(`/gallery${search}#!/Paris/a`)
    expect(hasColumnMismatch()).toBe(false)
    expect(readGalleryRoute()).toEqual({ folderTarget: '/Paris', imageTarget: '/Paris/a', directViewer: true })
    expect(location.search).toBe(`?column=${active}`)
  })

  it.each([other, '', 'private', `${active}&column=${other}`])('opens the parent on a mismatched link (%s)', value => {
    const { location } = open(`/gallery?similar=private&column=${value}#!/A%20%23/100%2520/new`)
    expect(hasColumnMismatch()).toBe(true)
    expect(location.href).toBe(`${origin}/gallery#/A%20%23/100%2520`)
    expect(readGalleryRoute().imageTarget).toBeNull()
  })

  it.each(['viewer', 'compare'])('retires old %s state before ordinary popstate listeners', kind => {
    const { location, history, events } = open('/gallery?tool=metrics#/Paris')
    if (kind === 'viewer') writeImageHash('/Paris/a', '/Paris')
    else writeCompareEntry({ paths: ['/Paris/a', '/Paris/b'], index: 0, loaded: 2 }, false)
    const previous = { ...history.state, localView: { query: 'private' }, updates: { paths: ['/Paris/a'] } }
    const href = location.href
    resetHistoryForImageColumn(other)
    expect(location.search).toBe('?tool=metrics')
    expect(location.hash).toBe('#/')
    history.replaceState(previous, '', href)
    let observed
    events.addEventListener('popstate', () => { observed = history.state })
    events.dispatchEvent(new Event('popstate'))
    expect(observed).toEqual({ workspaceId: 'table', imageColumnId: other })
    expect(location.href).toBe(`${origin}/gallery#/Paris`)
    expect(hasColumnMismatch()).toBe(true)
  })

  it('never carries a private review into another workspace, even with the same column', () => {
    const { history, location } = open('/gallery?similar=private#!/Paris/a', active, {
      workspaceId: 'another', imageColumnId: active, localView: { query: 'hidden' },
    })
    expect(location.href).toBe(`${origin}/gallery`)
    expect(history.state).toEqual({ workspaceId: 'table', imageColumnId: active })
  })
})
