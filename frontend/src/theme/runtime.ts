export type ThemePresetId = 'default' | 'teal' | 'charcoal'

export type ThemePreset = {
  id: ThemePresetId
  label: string
  accent: string
}

export const THEME_PRESETS: Record<ThemePresetId, ThemePreset> = {
  default: { id: 'default', label: 'Original', accent: '#3b82f6' },
  teal: { id: 'teal', label: 'Teal', accent: '#2dd4bf' },
  charcoal: { id: 'charcoal', label: 'Charcoal', accent: '#86b7ff' },
}

function getDocument(doc?: Document | null): Document | null {
  if (doc !== undefined) return doc
  if (typeof document === 'undefined') return null
  return document
}

export function isThemePresetId(value: string | null | undefined): value is ThemePresetId {
  return value === 'default' || value === 'teal' || value === 'charcoal'
}

export function resolveThemePresetId(value: string | null | undefined): ThemePresetId {
  return isThemePresetId(value) ? value : 'default'
}

// The inside curve and the lens share a center. Their gap is one pixel at 16px.
export const LENSLET_MARK = {
  viewBox: '0 0 32 32',
  frame: 'M2 12A10 10 0 0 1 12 2v8a10 10 0 0 0 10 10h8a10 10 0 0 1-10 10H8a6 6 0 0 1-6-6Z',
  lens: 'M30 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0Z',
}

export function buildThemedFaviconHref(color: string): string {
  const fill = color.trim() || THEME_PRESETS.default.accent
  const { viewBox, frame, lens } = LENSLET_MARK
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" color="${fill}" fill="currentColor">
    <style>
      @media (prefers-color-scheme:light){path{fill:color-mix(in srgb,currentColor 70%,black)}}
      @media (prefers-color-scheme:dark){path:last-child{fill:color-mix(in srgb,currentColor 60%,white)}}
    </style>
    <path d="${frame}"/><path d="${lens}"/>
  </svg>`
  return `data:image/svg+xml,${encodeURIComponent(svg)}`
}

export function upsertThemedFavicon(color: string, doc?: Document | null): string {
  const activeDocument = getDocument(doc)
  const href = buildThemedFaviconHref(color)
  if (!activeDocument) return href
  const head = activeDocument.head
  if (!head) return href
  // A separate 16px ICO candidate can win over the workspace SVG in Chromium.
  // Reuse the fallback link so the browser always has a single choice.
  let link = head.querySelector<HTMLLinkElement>('link[rel="icon"]')
  if (!link) {
    link = activeDocument.createElement('link')
    link.setAttribute('rel', 'icon')
    head.appendChild(link)
  }
  if (link.getAttribute('href') !== href) {
    link.setAttribute('type', 'image/svg+xml')
    link.setAttribute('sizes', 'any')
    link.setAttribute('href', href)
  }
  return href
}

export function applyThemePreset(themeId: string | null | undefined, doc?: Document | null): ThemePresetId {
  const resolvedThemeId = resolveThemePresetId(themeId)
  const preset = THEME_PRESETS[resolvedThemeId]
  const activeDocument = getDocument(doc)
  if (!activeDocument) return resolvedThemeId
  const root = activeDocument.documentElement
  root.style.setProperty('--accent', preset.accent)
  root.setAttribute('data-lenslet-theme', resolvedThemeId)
  upsertThemedFavicon(preset.accent, activeDocument)
  return resolvedThemeId
}
