import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { GRID_ITEM_SIZE_CONTRACT } from '../../lib/gridItemSize'
import {
  createDeferredWriteScheduler,
  type PersistedAppShellSettings,
} from '../model/appShellStateSync'

type PreferenceKey = keyof PersistedAppShellSettings

function readFlag(value: string | null) {
  if (value === '0' || value === '1') return value === '1'
}

function readBoolean(value: string | null) {
  if (value === 'false' || value === 'true') return value === 'true'
  return readFlag(value)
}

const preferences: {
  [K in PreferenceKey]: (value: string | null) => PersistedAppShellSettings[K] | undefined
} = {
  viewMode: value => value === 'grid' || value === 'adaptive' ? value : undefined,
  compactCaptions: readFlag,
  showMagnifier: readFlag,
  viewerQuality: value => value === 'preview' || value === 'original' ? value : undefined,
  preloadThumbnails: readFlag,
  gridItemSize: value => {
    const size = Number(value)
    const { min, max } = GRID_ITEM_SIZE_CONTRACT
    return size >= min && size <= max ? size : undefined
  },
  leftOpen: readBoolean,
  rightOpen: readBoolean,
  autoloadImageMetadata: readBoolean,
  compareOrderMode: value => value === 'gallery' || value === 'selection' ? value : undefined,
  proxyHttpOriginals: readBoolean,
}

const preferenceKeys = Object.keys(preferences) as PreferenceKey[]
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
  initial?: PersistedAppShellSettings,
): void {
  if (!previous) {
    for (const key of LEGACY_VIEW_STORAGE_KEYS) storage.removeItem(key)
    // A delayed first write can run after another window has already made
    // a choice. Only a difference from this window's first render is ours.
    previous = initial
  }
  // Another tab may have its own settings. Only save the values changed here.
  for (const key of preferenceKeys) {
    const value = settings[key]
    if (value == null || value === previous?.[key]) continue
    storage.setItem(key, String(typeof value === 'boolean' ? Number(value) : value))
  }
}

export function readPersistedSettingsFromStorage(storage: Storage): RestoredAppShellSettings {
  const restored: RestoredAppShellSettings = {}

  function read<K extends PreferenceKey>(key: K) {
    const value = preferences[key](storage.getItem(key))
    if (value !== undefined) restored[key] = value
  }
  preferenceKeys.forEach(read)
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

function settingsWriter(initial: PersistedAppShellSettings) {
  let saved: PersistedAppShellSettings | undefined
  return createDeferredWriteScheduler<PersistedAppShellSettings>((settings) => {
    try {
      writePersistedSettingsToStorage(window.localStorage, settings, saved, initial)
      saved = settings
    } catch {
      // Keep the live preference even if storage is unavailable.
    }
  })
}

export function usePersistedAppShellSettings(settings: PersistedAppShellSettings): void {
  const [writer] = useState(() => settingsWriter(settings))
  const previous = useRef<PersistedAppShellSettings>()
  useLayoutEffect(() => {
    const last = previous.current
    const discrete = preferenceKeys.some(key => key !== 'gridItemSize' && settings[key] !== last?.[key])
    if (!discrete && settings.gridItemSize === last?.gridItemSize) return
    previous.current = settings
    writer.schedule(settings)
    // Dragging the size slider can produce many changes per second. Commit
    // discrete choices right away, before a reload or another tab can read them.
    if (last && discrete) writer.flush()
  }, [settings, writer])

  useEffect(() => {
    // Capture the final position of a mouse, touch or keyboard size adjustment.
    const events = ['pagehide', 'beforeunload', 'pointerup', 'keyup']
    for (const event of events) window.addEventListener(event, writer.flush)
    return () => {
      for (const event of events) window.removeEventListener(event, writer.flush)
      writer.flush()
    }
  }, [writer])
}
