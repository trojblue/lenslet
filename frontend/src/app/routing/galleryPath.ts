import { getParentPath, sanitizePath } from '../../lib/paths'

const IMAGE_HASH = /^!(0|[1-9]\d*)?(\/.*)$/

export type HashTargets = {
  folderTarget: string
  imageTarget: string | null
}

// A recursive review needs only the number of leading folder segments.
// The image already contains the entire path. Never append a separate path.
function ancestorDepth(path: string, folder?: string): string {
  if (!folder || folder === getParentPath(path) || sanitizePath(folder) !== folder) return ''
  if (folder === '/') return '0'
  return path.startsWith(`${folder}/`) ? String(folder.split('/').length - 1) : ''
}

export function buildGalleryHash(path: string, target: 'folder' | 'image', folder?: string): string {
  const normalized = sanitizePath(path)
  const encoded = normalized.split('/').map(encodeURIComponent).join('/')
  return target === 'image' ? `#!${ancestorDepth(normalized, folder)}${encoded}` : `#${encoded}`
}

/**
 * Resolve a raw hash into the browse scope and optional viewer image.
 *
 * `#!/a/b/p.jpg` opens in /a/b, `#!1/a/b/p.jpg` in /a and `#!0/a/b/p.jpg` in /.
 * Plain hashes always target folders.
 */
export function resolveHashTargets(raw: string): HashTargets {
  const image = IMAGE_HASH.exec(raw)
  if (!image && raw.startsWith('!')) return { folderTarget: '/', imageTarget: null }
  let path: string
  try {
    path = sanitizePath(decodeURIComponent(image?.[2] ?? raw))
  } catch {
    return { folderTarget: '/', imageTarget: null }
  }
  if (!image || path === '/') return { folderTarget: path, imageTarget: null }
  // Slice only the actual ancestors, even for an expired or oversized depth.
  const folders = path.split('/').slice(1, -1)
  const depth = image[1] === undefined ? folders.length : Number(image[1])
  return { folderTarget: '/' + folders.slice(0, depth).join('/'), imageTarget: path }
}
