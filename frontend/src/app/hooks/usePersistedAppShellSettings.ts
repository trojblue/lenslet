import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { GRID_ITEM_SIZE_CONTRACT } from '../../lib/gridItemSize'
import {
  createDeferredWriteScheduler,
  type PersistedAppShellSettings,
} from '../model/appShellStateSync'

const STORAGE_KEYS = {
  viewMode: 'viewMode',
  compactCaptions: 'compactCaptions',
  showMagnifier: 'showMagnifier',
  viewerQuality: 'viewerQuality',
  preloadThumbnails: 'preloadThumbnails',
  gridItemSize: 'gridItemSize',
  leftOpen: 'leftOpen',
  rightOpen: 'rightOpen',
  autoloadImageMetadata: 'autoloadImageMetadata',
  compareOrderMode: 'compareOrderMode',
  proxyHttpOriginals: 'proxyHttpOriginals',
} as const satisfies Record<keyof PersistedAppShellSettings, string>

const preferenceKeys = Object.keys(STORAGE_KEYS) as Array<keyof PersistedAppShellSettings>
const LEGACY_VIEW_STORAGE_KEYS = [
  'viewState',
  'sortKey',
  'sortDir',
  'sortSpec',
  'filterAst',
  'selectedMetric',
] as const

export type RestoredAppShellSettings = Partial<PersistedAppShellSettings>

export function writePersistedSettingsToStorage(
  storage: Storage,
  settings: PersistedAppShellSettings,
  previous?: PersistedAppShellSettings,
): void {
  if (!previous) {
    for (const key of LEGACY_VIEW_STORAGE_KEYS) storage.removeItem(key)
  }
  // Another tab may have its own settings. Only save the values changed here.
  for (const key of preferenceKeys) {
    const value = settings[key]
    if (value == null || value === previous?.[key]) continue
    storage.setItem(STORAGE_KEYS[key], String(typeof value === 'boolean' ? Number(value) : value))
  }
}

export function readPersistedSettingsFromStorage(storage: Storage): RestoredAppShellSettings {
  const restored: RestoredAppShellSettings = {}

  const storedViewMode = storage.getItem(STORAGE_KEYS.viewMode)
  if (storedViewMode === 'grid' || storedViewMode === 'adaptive') {
    restored.viewMode = storedViewMode
  }

  const storedGridSize = storage.getItem(STORAGE_KEYS.gridItemSize)
  if (storedGridSize) {
    const size = Number(storedGridSize)
    if (
      !Number.isNaN(size)
      && size >= GRID_ITEM_SIZE_CONTRACT.min
      && size <= GRID_ITEM_SIZE_CONTRACT.max
    ) {
      restored.gridItemSize = size
    }
  }

  const quality = storage.getItem(STORAGE_KEYS.viewerQuality)
  if (quality === 'preview' || quality === 'original') restored.viewerQuality = quality

  for (const key of ['compactCaptions', 'showMagnifier', 'preloadThumbnails'] as const) {
    const value = storage.getItem(STORAGE_KEYS[key])
    if (value === '0' || value === '1') restored[key] = value === '1'
  }

  for (const key of ['leftOpen', 'rightOpen'] as const) {
    const value = storage.getItem(STORAGE_KEYS[key])
    if (value === '0' || value === 'false') restored[key] = false
    if (value === '1' || value === 'true') restored[key] = true
  }

  const storedAutoloadImageMetadata = storage.getItem(STORAGE_KEYS.autoloadImageMetadata)
  if (storedAutoloadImageMetadata === '0' || storedAutoloadImageMetadata === 'false') {
    restored.autoloadImageMetadata = false
  } else if (storedAutoloadImageMetadata === '1' || storedAutoloadImageMetadata === 'true') {
    restored.autoloadImageMetadata = true
  }

  const storedCompareOrderMode = storage.getItem(STORAGE_KEYS.compareOrderMode)
  if (storedCompareOrderMode === 'gallery' || storedCompareOrderMode === 'selection') {
    restored.compareOrderMode = storedCompareOrderMode
  }

  const storedProxyHttpOriginals = storage.getItem(STORAGE_KEYS.proxyHttpOriginals)
  if (storedProxyHttpOriginals === '1' || storedProxyHttpOriginals === 'true') {
    restored.proxyHttpOriginals = true
  } else if (storedProxyHttpOriginals === '0' || storedProxyHttpOriginals === 'false') {
    restored.proxyHttpOriginals = false
  }

  return restored
}

export function readInitialPersistedAppShellSettings(): RestoredAppShellSettings {
  if (typeof window === 'undefined') return {}
  try {
    return readPersistedSettingsFromStorage(window.localStorage)
  } catch {
    return {}
  }
}

function settingsWriter() {
  let saved: PersistedAppShellSettings | undefined
  return createDeferredWriteScheduler<PersistedAppShellSettings>((settings) => {
    try {
      writePersistedSettingsToStorage(window.localStorage, settings, saved)
      saved = settings
    } catch {
      // Keep the live preference even if storage is unavailable.
    }
  })
}

export function usePersistedAppShellSettings(settings: PersistedAppShellSettings): void {
  const writer = useMemo(settingsWriter, [])
  const previous = useRef<PersistedAppShellSettings>()
  useLayoutEffect(() => {
    const last = previous.current
    const changed = preferenceKeys.filter((key) => settings[key] !== last?.[key])
    if (!changed.length) return
    previous.current = settings
    writer.schedule(settings)
    // Dragging the size slider can produce many changes per second. Commit
    // discrete choices right away, before a reload or another tab can read them.
    if (last && changed.some((key) => key !== 'gridItemSize')) writer.flush()
  }, [settings, writer])

  useEffect(() => {
    const flush = () => writer.flush()
    window.addEventListener('pagehide', flush)
    window.addEventListener('beforeunload', flush)
    // Capture the final position of a mouse, touch or keyboard size adjustment.
    window.addEventListener('pointerup', flush)
    window.addEventListener('keyup', flush)
    return () => {
      window.removeEventListener('pagehide', flush)
      window.removeEventListener('beforeunload', flush)
      window.removeEventListener('pointerup', flush)
      window.removeEventListener('keyup', flush)
      writer.flush()
    }
  }, [writer])
}
