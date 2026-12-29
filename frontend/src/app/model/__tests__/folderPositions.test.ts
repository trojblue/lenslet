import { describe, expect, it } from 'vitest'
import { createFolderPositions, resumeFolderPosition } from '../folderPositions'

const anchor = { path: '/Album/a.jpg', windowStart: 0, offset: 42, imageHeight: 240, index: 90 }

describe('folder positions', () => {
  it('follows a surviving photo or resumes at its old place after a peer edit', () => {
    const rows = ['/Album/b.jpg', '/Album/c.jpg', '/Album/d.jpg']
    expect(resumeFolderPosition(anchor, [...rows, anchor.path], 89)).toBe(anchor)
    expect(resumeFolderPosition(anchor, rows, 89)).toEqual({ ...anchor, path: rows[1] })
    expect(resumeFolderPosition(anchor, rows, 0)).toEqual({ ...anchor, path: rows[2] })
    expect(resumeFolderPosition(anchor, [], 0)).toBe(anchor)
  })

  it('starts an edited filter at its first result only at the absolute start', () => {
    const folders = createFolderPositions()
    const first = { ...anchor, index: 0, offset: 0 }
    folders.save('/Album', first, 0)
    expect(folders.read('/Album', 'filter')).toBeNull()
    expect(folders.read('/Album', 'resume')).toEqual(first)

    folders.save('/Album', { ...first, offset: 1 }, 0)
    expect(folders.read('/Album', 'filter')?.offset).toBe(1)
    folders.save('/Album', first, 1000)
    expect(folders.read('/Album', 'filter')?.index).toBe(1000)
  })

  it('remembers the absolute index, photo and visible offset within a later page', () => {
    const folders = createFolderPositions()
    folders.save('/Album', anchor, 3000)
    folders.save('/Album ', { ...anchor, path: '/Album /b.jpg' }, 0)
    expect(folders.read('/Album')).toEqual({ ...anchor, index: 3090, windowStart: 3000 })
    expect(folders.read('/Album ')?.path).toBe('/Album /b.jpg')
    expect(folders.read('/New')).toBeNull()
  })

  it('invalidates only the refreshed subtree and clears everything on a source change', () => {
    const folders = createFolderPositions()
    for (const path of ['/', '/Album', '/Album/Day 1', '/Album 2']) folders.save(path, anchor, 0)
    folders.invalidateSubtree('/Album')
    expect(folders.read('/Album')).toBeNull()
    expect(folders.read('/Album/Day 1')).toBeNull()
    expect(folders.read('/Album 2')).toEqual(anchor)
    expect(folders.read('/')).toEqual(anchor)
    folders.invalidateSubtree('/')
    expect(folders.read('/')).toBeNull()
    expect(folders.read('/Album 2')).toBeNull()
  })

  it('keeps the current viewport during refresh, including when the root is open', () => {
    for (const current of ['/', '/Album/Day 1']) {
      const folders = createFolderPositions()
      folders.save(current, anchor, 1000)
      folders.save('/Album', anchor, 0)
      folders.invalidateSubtree('/', current)
      expect(folders.read(current)).toEqual({ ...anchor, index: 1090, windowStart: 1000 })
      expect(folders.read('/Album')).toBeNull()
      folders.invalidateSubtree('/')
      expect(folders.read(current)).toBeNull()
    }
  })
})
