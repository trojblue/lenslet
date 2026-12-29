import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryStorage } from '../../lib/__tests__/fixtures'
import {
  createDeferredWriteScheduler,
  type PersistedAppShellSettings,
} from '../model/appShellStateSync'
import {
  readInitialPersistedAppShellSettings,
  readPersistedSettingsFromStorage,
  writePersistedSettingsToStorage,
} from '../hooks/usePersistedAppShellSettings'

function makeSettings(overrides: Partial<PersistedAppShellSettings> = {}): PersistedAppShellSettings {
  return {
    viewMode: 'adaptive',
    gridItemSize: 220,
    leftOpen: true,
    rightOpen: true,
    autoloadImageMetadata: true,
    compareOrderMode: 'gallery',
    proxyHttpOriginals: false,
    compactCaptions: false,
    showMagnifier: true,
    preloadThumbnails: false,
    ...overrides,
  }
}

describe('settings persistence scheduling', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('coalesces repeated writes and commits the latest snapshot during idle time', () => {
    const write = vi.fn<(settings: PersistedAppShellSettings) => void>()
    const requestIdleCallback = vi.fn((callback: () => void) => {
      callback()
      return 1
    })
    vi.stubGlobal('requestIdleCallback', requestIdleCallback)
    vi.stubGlobal('cancelIdleCallback', vi.fn())

    const scheduler = createDeferredWriteScheduler(write, 100)

    scheduler.schedule(makeSettings({ viewMode: 'grid' }))
    scheduler.schedule(makeSettings({ viewMode: 'adaptive', gridItemSize: 260 }))

    vi.advanceTimersByTime(99)
    expect(write).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(requestIdleCallback).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledExactlyOnceWith(makeSettings({ viewMode: 'adaptive', gridItemSize: 260 }))
  })

  it('flushes the pending snapshot immediately', () => {
    const write = vi.fn<(settings: PersistedAppShellSettings) => void>()
    const scheduler = createDeferredWriteScheduler(write, 100)

    const pending = makeSettings({ leftOpen: false })
    scheduler.schedule(pending)
    scheduler.flush()

    expect(write).toHaveBeenCalledExactlyOnceWith(pending)

    vi.runAllTimers()
    expect(write).toHaveBeenCalledExactlyOnceWith(pending)
  })
})

describe('settings persistence view-state contract', () => {
  it('keeps an independent caption choice made in another window during a resize', () => {
    const storage = new MemoryStorage()
    const before = makeSettings()
    writePersistedSettingsToStorage(storage, before)
    writePersistedSettingsToStorage(storage, { ...before, compactCaptions: true }, before)
    writePersistedSettingsToStorage(storage, { ...before, gridItemSize: 260 }, before)
    expect(readPersistedSettingsFromStorage(storage)).toMatchObject({
      compactCaptions: true, gridItemSize: 260,
    })
  })

  it('keeps peer choices when the first idle write runs late, even after a local edit', () => {
    const storage = new MemoryStorage()
    const initial = makeSettings({ viewerQuality: 'preview' })
    const peer = { ...initial, compactCaptions: true, showMagnifier: false, viewerQuality: 'original' as const }
    writePersistedSettingsToStorage(storage, initial, undefined, initial)
    expect(storage.getItem('viewerQuality')).toBeNull()
    writePersistedSettingsToStorage(storage, peer, initial)
    writePersistedSettingsToStorage(storage, initial, undefined, initial)
    writePersistedSettingsToStorage(storage, { ...initial, gridItemSize: 300 }, undefined, initial)
    expect(readPersistedSettingsFromStorage(storage)).toEqual({
      compactCaptions: true, showMagnifier: false, viewerQuality: 'original', gridItemSize: 300,
    })
  })

  it('persists personal display settings and clears stored analysis state', () => {
    const filters = { and: [{ starsIn: { values: [5] } }] }
    const analysis = {
      viewState: JSON.stringify({ sort: { kind: 'metric', key: 'saved_score', dir: 'desc' }, filters }),
      sortSpec: JSON.stringify({ kind: 'builtin', key: 'name', dir: 'asc' }),
      filterAst: JSON.stringify(filters),
      selectedMetric: 'score',
    }
    const storage = new MemoryStorage(analysis)
    const settings: PersistedAppShellSettings = {
      viewMode: 'grid',
      gridItemSize: 260,
      compactCaptions: true,
      showMagnifier: false,
      viewerQuality: 'original',
      preloadThumbnails: true,
      leftOpen: false,
      rightOpen: true,
      autoloadImageMetadata: true,
      compareOrderMode: 'selection',
      proxyHttpOriginals: true,
    }
    writePersistedSettingsToStorage(storage, { ...settings })
    for (const key of Object.keys(analysis)) expect(storage.getItem(key)).toBeNull()
    expect(readPersistedSettingsFromStorage(storage)).toEqual(settings)
  })

  it('saves viewer quality only after a choice and keeps it across writes from another tab', () => {
    const storage = new MemoryStorage()
    const tab = makeSettings()
    writePersistedSettingsToStorage(storage, tab)
    expect(storage.getItem('viewerQuality')).toBeNull()
    const originals = makeSettings({ viewerQuality: 'original' })
    writePersistedSettingsToStorage(storage, originals, tab)
    expect(readPersistedSettingsFromStorage(storage).viewerQuality).toBe('original')
    writePersistedSettingsToStorage(storage, makeSettings({ viewerQuality: 'preview' }), originals)
    writePersistedSettingsToStorage(storage, { ...tab, compactCaptions: true }, tab)
    expect(readPersistedSettingsFromStorage(storage).viewerQuality).toBe('preview')
  })

  it('only persists explicit panel choices, leaving the default layout responsive', () => {
    const storage = new MemoryStorage()
    writePersistedSettingsToStorage(storage, makeSettings({ leftOpen: undefined, rightOpen: undefined }))
    expect(storage.getItem('leftOpen')).toBeNull()
    expect(storage.getItem('rightOpen')).toBeNull()
    writePersistedSettingsToStorage(storage, makeSettings({ leftOpen: true, rightOpen: true }))
    expect(readPersistedSettingsFromStorage(storage)).toMatchObject({ leftOpen: true, rightOpen: true })
  })

  it('does not restore legacy separate sort, filter, or selected metric keys', () => {
    const key = '@derived/rubric_1'
    const storage = new MemoryStorage({
      sortSpec: JSON.stringify({ kind: 'metric', key, dir: 'desc' }),
      filterAst: JSON.stringify({ and: [{ metricRange: { key, min: 0, max: 1 } }] }),
      selectedMetric: key,
    })

    expect(readPersistedSettingsFromStorage(storage)).toEqual({})
  })

  it('rejects invalid personal settings while retaining independently valid values', () => {
    const storage = new MemoryStorage({
      viewMode: 'masonry',
      gridItemSize: '9999',
      leftOpen: 'sometimes',
      showMagnifier: 'bad',
      viewerQuality: 'sometimes',
      preloadThumbnails: 'invalid',
      compactCaptions: '',
      rightOpen: '0',
      autoloadImageMetadata: 'true',
      compareOrderMode: 'side-by-side',
      proxyHttpOriginals: '1',
    })

    expect(readPersistedSettingsFromStorage(storage)).toEqual({
      rightOpen: false,
      autoloadImageMetadata: true,
      proxyHttpOriginals: true,
    })
  })

  it('uses deterministic defaults when no browser storage exists', () => {
    expect(readInitialPersistedAppShellSettings()).toEqual({})
  })
})
