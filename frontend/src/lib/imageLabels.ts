import { folderContains, getImageLabel } from './paths'

export type ImageLabel = (path: string) => string

// Direct links and peer edits can refer to photos outside the loaded grid.
// Their identity must survive a filter, a page change or a collapsed tree.
export function galleryPathLabel(path: string): string {
  return path.replace(/^\//, '')
}

function folder(path: string): string {
  return path.slice(0, path.lastIndexOf('/') + 1)
}

// Start at the first folder that differs, so a narrow card shows the
// distinguishing directory even when there are deeper folders below it.
export function withoutCommonFolders(paths: readonly string[]): string[] {
  const names = paths.map((path) => path.replaceAll('\\', '/'))
  let prefix = folder(names[0] ?? '')
  for (const name of names) {
    while (prefix && !name.startsWith(prefix)) prefix = folder(prefix.slice(0, -1))
  }
  return names.map((name) => name.slice(prefix.length).replace(/^\//, '') || name)
}

// Only duplicate names need a path lookup. Use gallery paths, never storage URLs.
export function createImageLabeler(paths: readonly string[], gallery = '/'): ImageLabel {
  const byName = new Map<string, string | string[]>()
  for (const path of paths) {
    const name = getImageLabel(path)
    const found = byName.get(name)
    if (found === undefined) byName.set(name, path)
    else if (Array.isArray(found)) found.push(path)
    else if (found !== path) byName.set(name, [found, path])
  }

  const labels = new Map<string, string>()
  for (const group of byName.values()) {
    if (typeof group === 'string') continue
    const names = withoutCommonFolders(group)
    group.forEach((path, i) => labels.set(path, names[i]))
  }
  if (!labels.size && gallery === '/') return getImageLabel
  const inGallery = folderContains(gallery)
  // A peer update or an unsaved edit can open a different run without
  // changing the gallery. Its basename could also occur in this folder.
  return path => gallery === '/' || inGallery(path) ? labels.get(path) ?? getImageLabel(path) : path
}
