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

const DYNAMIC_FAVICON_ATTR = 'data-lenslet-dynamic-favicon'
const DYNAMIC_FAVICON_SELECTOR = `link[${DYNAMIC_FAVICON_ATTR}="1"]`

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

export const APERTURE_BLADE = 'M1.2 7.75A11.6 11.6 0 0 1 10.28.53L14.45 7.75Z'
export const BLADE_ANGLES = [0, 60, 120, 180, 240, 300]

function buildFaviconSvg(fill: string): string {
  const blades = BLADE_ANGLES.map((angle) => (
    `<path transform="rotate(${angle} 12 12)" d="${APERTURE_BLADE}"/>`
  )).join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-1 -1 26 26" fill="${fill}" stroke="#111" stroke-width="1">${blades}</svg>`
}

export function buildThemedFaviconHref(color: string): string {
  const fill = color.trim() || THEME_PRESETS.default.accent
  const svg = buildFaviconSvg(fill)
  return `data:image/svg+xml,${encodeURIComponent(svg)}#accent=${encodeURIComponent(fill)}`
}

export function upsertThemedFavicon(color: string, doc?: Document | null): string {
  const activeDocument = getDocument(doc)
  const href = buildThemedFaviconHref(color)
  if (!activeDocument) return href
  const head = activeDocument.head
  if (!head) return href
  let link = head.querySelector(DYNAMIC_FAVICON_SELECTOR) as HTMLLinkElement | null
  if (!link) {
    link = activeDocument.createElement('link')
    link.setAttribute(DYNAMIC_FAVICON_ATTR, '1')
    link.setAttribute('rel', 'icon')
    link.setAttribute('type', 'image/svg+xml')
    head.appendChild(link)
  }
  if (link.getAttribute('href') !== href) {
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
