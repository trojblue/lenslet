import { addedPaths, folderContains, getImageLabel } from './paths'

export type ImageLabel = (path: string) => string

// Direct links and peer edits can refer to photos outside the loaded grid.
// Their identity must survive a filter, a page change or a collapsed tree.
export function galleryPathLabel(path: string): string {
  return path.replace(/^\//, '')
}

function folder(path: string): string {
  return path.slice(0, path.lastIndexOf('/') + 1)
}

function commonFolder(prefix: string, name: string): string {
  while (prefix && !name.startsWith(prefix)) prefix = folder(prefix.slice(0, -1))
  return prefix
}

function relativeName(name: string, prefix: string): string {
  return name.slice(prefix.length).replace(/^\//, '') || name
}

// Start at the first folder that differs, so a narrow card shows the
// distinguishing directory even when there are deeper folders below it.
export function withoutCommonFolders(paths: readonly string[]): string[] {
  const names = paths.map(path => path.replaceAll('\\', '/'))
  const prefix = names.reduce(commonFolder, folder(names[0] ?? ''))
  return names.map(name => relativeName(name, prefix))
}

type Siblings = { prefix: string; paths: Set<string> }
type Names = ReadonlyMap<string, string | Siblings>

function indexNames(paths: readonly string[]): Names {
  const names = new Map<string, string | Siblings>()
  for (const path of paths) {
    const name = getImageLabel(path)
    const found = names.get(name)
    if (found === undefined) names.set(name, path)
    else if (found !== path) {
      const group = typeof found === 'string'
        ? { prefix: folder(found.replaceAll('\\', '/')), paths: new Set([found]) }
        : found
      group.prefix = commonFolder(group.prefix, path.replaceAll('\\', '/'))
      group.paths.add(path)
      names.set(name, group)
    }
  }
  return names
}

export type ImageLabels = {
  paths: readonly string[]
  gallery: string
  pages: readonly Names[]
  label: ImageLabel
}

// Keep each page immutable. A new sibling can change an older photo's
// label, but only for the new presentation. Even thousands of identical
// filenames need just one common folder lookup per page.
export function imageLabels(paths: readonly string[], gallery = '/', previous?: ImageLabels): ImageLabels {
  const added = previous && gallery === previous.gallery ? addedPaths(previous.paths, paths) : null
  if (previous && added?.length === 0) return previous
  const pages = previous && added ? [...previous.pages, indexNames(added)] : [indexNames(paths)]
  const inGallery = folderContains(gallery)
  const label = (path: string) => {
    if (gallery !== '/' && !inGallery(path)) return path
    const name = getImageLabel(path)
    let member = false
    let prefix: string | undefined
    for (const page of pages) {
      const match = page.get(name)
      if (match === undefined) continue
      if (match === path) {
        member = true
        continue
      }
      if (typeof match !== 'string') member ||= match.paths.has(path)
      const other = typeof match === 'string' ? match.replaceAll('\\', '/') : match.prefix
      prefix = commonFolder(prefix ?? folder(path.replaceAll('\\', '/')), other)
    }
    // Filtered photos in this gallery can still appear in peer updates.
    return member && prefix !== undefined ? relativeName(path.replaceAll('\\', '/'), prefix) : name
  }
  return { paths, gallery, pages, label }
}
