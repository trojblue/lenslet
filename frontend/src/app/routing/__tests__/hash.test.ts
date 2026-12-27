import { describe, expect, it, vi } from 'vitest'
import {
  buildGalleryHash, getPathName, readGalleryRoute, resolveHashTargets, viewerMatchesPreviousGallery, viewerReturnsToImage,
  writeImageHash,
} from '../hash'
import { withSimilarityRoute } from '../similarity'

describe('returning from the viewer', () => {
  it('can pop the original gallery only when both public and private filters are unchanged', () => {
    const location = { hash: '#/Travel', search: '?tool=metrics' }
    const history = {
      state: { localView: { notes: 'review' } },
      pushState(state: { localView: { notes: string } }) { this.state = state },
    }
    vi.stubGlobal('window', { location, history })
    try {
      expect(viewerMatchesPreviousGallery()).toBe(false)
      writeImageHash('/Travel/shot.jpg', '/Travel')
      expect(viewerMatchesPreviousGallery()).toBe(true)
      expect(viewerReturnsToImage()).toBe(false)
      location.search = '?tool=metrics&column=opaque'
      expect(viewerMatchesPreviousGallery()).toBe(true)
      location.search = '?tool=folders'
      expect(viewerMatchesPreviousGallery()).toBe(false)
      location.search = '?tool=metrics'
      expect(viewerMatchesPreviousGallery()).toBe(true)
      history.state.localView = { notes: 'rejected' }
      expect(viewerMatchesPreviousGallery()).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('returns to the prior image only for a review opened over an unchanged viewer', () => {
    const location = { hash: '#!/Travel/first.jpg', search: '' }
    const history = { state: {}, pushState(state: object) { this.state = state } }
    const review = { paths: ['/Other/edited.jpg'], selection: ['/Travel/first.jpg'] }
    vi.stubGlobal('window', { location, history })
    try {
      writeImageHash(review.paths[0], '/Travel', review)
      expect(viewerReturnsToImage()).toBe(true)
      expect(readGalleryRoute().folderTarget).toBe('/Travel')
      location.search = '?q=changed'
      expect(viewerReturnsToImage()).toBe(false)
      location.hash = '#/Travel'
      writeImageHash(review.paths[0], '/Travel', review)
      expect(viewerReturnsToImage()).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each(['/', '/Run 11'])('keeps the gallery %s through Forward, reload and a fresh paste', folder => {
    const image = '/Run 11/Rejected #2/prediction_7.jpg'
    const location = { hash: buildGalleryHash(folder, 'folder'), search: '' }
    const history = {
      state: {},
      pushState(state: object, _: string, hash: string) { this.state = state; location.hash = hash },
    }
    vi.stubGlobal('window', { location, history })
    try {
      writeImageHash(image, folder)
      expect(readGalleryRoute()).toEqual({ folderTarget: folder, imageTarget: image, directViewer: false })
      // A pasted address keeps the order but has no previous gallery entry to pop.
      history.state = {}
      expect(readGalleryRoute()).toEqual({ folderTarget: folder, imageTarget: image, directViewer: true })
      expect(viewerMatchesPreviousGallery()).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps a cross-folder result in its originating search without overriding plain folder hashes', () => {
    const route = {
      folder: '/Run 11', path: '/Run 11/query.jpg', embedding: 'embedding', limit: 20, minimum: null,
    }
    const location = { hash: '#!/Run%202/result.jpg', search: withSimilarityRoute('', route) }
    vi.stubGlobal('window', { location, history: { state: {} } })
    try {
      expect(readGalleryRoute().folderTarget).toBe('/Run 11')
      location.hash = '#/Run%202'
      expect(readGalleryRoute()).toEqual({ folderTarget: '/Run 2', imageTarget: null, directViewer: false })
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('gallery hash round trips', () => {
  it.each([
    ['/', '#!0'],
    ['/!0', '#!1'],
    ['/!0/雨 #?', '#!2'],
    ['/!0/雨 #?/%2F', '#!'],
  ])('encodes just the ancestor depth when reviewing from %s', (folder, marker) => {
    const path = '/!0/雨 #?/%2F/!1%20?x#%.jpg'
    const hash = buildGalleryHash(path, 'image', folder)
    expect(hash).toBe(`${marker}/!0/%E9%9B%A8%20%23%3F/%252F/!1%2520%3Fx%23%25.jpg`)
    expect(resolveHashTargets(hash.slice(1))).toEqual({ folderTarget: folder, imageTarget: path })
  })

  it('never copies a noncanonical, unrelated or partial folder name into a viewer link', () => {
    const path = '/Run 10/day/01.png'
    for (const folder of ['/Run 1', '/Run 10/', 'Run 10', '//Run 10', '/home/user', '../Run 10', path]) {
      expect(buildGalleryHash(path, 'image', folder)).toBe('#!/Run%2010/day/01.png')
    }
  })

  it.each([
    ['/Before', 'Rain after sunrise, Düsseldorf.jpg'],
    ['/撮影 📷/Café, 서울 + 冬 🍇', '👩🏾‍🎨 #1 (夜景) • 50% & sun+sky.jpg'],
    ['/Labels [final]', 'Ana’s 5" × 7" print? #8; @2x.jpg'],
    ['/100%20natural', 'print%2Fpreview.jpg'],
    ['/ Album /Draft ', ' print.jpg'],
  ])('keeps folder and image identities in %s', (folder, name) => {
    const path = `${folder}/${name}`
    const folderHash = buildGalleryHash(folder, 'folder')
    const imageHash = buildGalleryHash(path, 'image')
    expect(resolveHashTargets(folderHash.slice(1))).toEqual({ folderTarget: folder, imageTarget: null })
    expect(resolveHashTargets(imageHash.slice(1))).toEqual({ folderTarget: folder, imageTarget: path })
    expect(getPathName(path)).toBe(name)
  })

  it('keeps a nested album link longer than 512 characters', () => {
    const folder = `/Archive${'/Southwest'.repeat(60)}`
    const path = `${folder}/Rain after sunrise, Düsseldorf.jpg`
    const hash = buildGalleryHash(path, 'image')
    expect(resolveHashTargets(hash.slice(1))).toEqual({ folderTarget: folder, imageTarget: path })
  })

  it('escapes reserved characters exactly once and keeps path separators readable', () => {
    expect(buildGalleryHash('/A + B/#1?&.jpg', 'image')).toBe('#!/A%20%2B%20B/%231%3F%26.jpg')
    expect(buildGalleryHash('/Labels/100%20natural.jpg', 'image')).toBe('#!/Labels/100%2520natural.jpg')
    expect(buildGalleryHash('/Labels/100 natural.jpg', 'image')).toBe('#!/Labels/100%20natural.jpg')
  })
})

describe('resolveHashTargets', () => {
  it('ignores out-of-range depths without losing the actual image or entering another folder', () => {
    for (const depth of ['2', '3', '9999999999999999999999999999999999']) {
      expect(resolveHashTargets(`!${depth}/Run/day/01.png`)).toEqual({
        folderTarget: '/Run/day', imageTarget: '/Run/day/01.png',
      })
    }
  })

  it('decodes URL-encoded Unicode and spaces in a folder link', () => {
    const path = '/3 高/アニメ/한글/画面.webp'
    expect(resolveHashTargets(encodeURI(path))).toEqual({ folderTarget: path, imageTarget: null })
  })

  it('falls back to the gallery for malformed or unsafe URL fragments', () => {
    for (const hash of [
      '%E0%A4%A', '!/A/%', '!/a/%2E%2E/b', '/a%2f..%2fb', '!/a%5Cb', '!/a%00b',
      '!1/a/%2E%2E/p.jpg', '!00/a/b', '!-1/a/b', '!1.5/a/b', '!%31/a/b', '!other/a/b',
    ]) {
      expect(resolveHashTargets(hash)).toEqual({ folderTarget: '/', imageTarget: null })
    }
  })

  it('uses explicit viewer hashbang routes for extensionless image ids', () => {
    const path = '/img.metanomaly.co/r2/a2Vtb25vX2NodW5rXzAwMjc2JDg3MDkxMzUzNiQxNjIzNDY'

    expect(resolveHashTargets(`!${path}`)).toEqual({
      folderTarget: '/img.metanomaly.co/r2',
      imageTarget: path,
    })
  })

  it('keeps plain extensionless hashes as folder routes', () => {
    const path = '/img.metanomaly.co/r2'

    expect(resolveHashTargets(path)).toEqual({
      folderTarget: path,
      imageTarget: null,
    })
  })

  it('keeps loaded item paths as folder hashes unless the route uses hashbang', () => {
    const path = '/img.metanomaly.co/r2/extensionless-image-id'

    expect(resolveHashTargets(path)).toEqual({
      folderTarget: path,
      imageTarget: null,
    })
  })

  it('keeps plain extension-based hashes as folder routes', () => {
    expect(resolveHashTargets('/gallery/sample.webp')).toEqual({
      folderTarget: '/gallery/sample.webp',
      imageTarget: null,
    })
  })
})
