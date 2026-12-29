import { describe, expect, it } from 'vitest'
import { browserDecodeMediaError } from '../../../lib/mediaResourceState'
import { getViewerImagePresentation, viewerImageLayers } from '../Viewer'

const a = { key: 'a', path: '/set/a.jpg', direct: null, unsupported: null }
const b = { ...a, key: 'b', path: '/set/b.jpg' }

describe('viewer image presentation', () => {
  it('keeps the previous resource visible as transitional while a new path loads', () => {
    expect(getViewerImagePresentation('/set/a.jpg', '/set/a.jpg')).toEqual({
      isPresented: true,
      opacity: 1,
    })
  })

  it('hides a current resource until it has decoded for the active path', () => {
    expect(getViewerImagePresentation('/set/b.jpg', '/set/a.jpg')).toEqual({
      isPresented: false,
      opacity: 0,
    })
  })

  it('shows the current resource after decode', () => {
    expect(getViewerImagePresentation('/set/b.jpg', '/set/b.jpg')).toEqual({
      isPresented: true,
      opacity: 1,
    })
  })

  it('retains a single decoded layer when a pending navigation is canceled', () => {
    const first = { request: a, error: null }
    expect(viewerImageLayers(b, first)).toEqual({ displayed: a, layers: [a, b] })
    expect(viewerImageLayers(a, first)).toEqual({ displayed: a, layers: [a] })
  })

  it('skips overtaken decodes during key repeat only while there is a photo to retain', () => {
    const first = { request: a, error: null }
    expect(viewerImageLayers(b, first, true)).toEqual({ displayed: a, layers: [a] })
    expect(viewerImageLayers(b, first, false)).toEqual({ displayed: a, layers: [a, b] })
    expect(viewerImageLayers(b, null, true)).toEqual({ displayed: null, layers: [b] })
  })

  it('retires failed decoders until the user retries or navigates', () => {
    const failed = { request: b, error: browserDecodeMediaError() }
    const retry = { ...b, key: 'b-2' }
    expect(viewerImageLayers(b, failed)).toEqual({ displayed: null, layers: [] })
    expect(viewerImageLayers(retry, failed)).toEqual({ displayed: null, layers: [retry] })
    expect(viewerImageLayers(a, failed)).toEqual({ displayed: null, layers: [a] })
    const missing = { ...b, unsupported: 'No source file' }
    expect(viewerImageLayers(missing, { request: missing, error: null }))
      .toEqual({ displayed: null, layers: [] })
  })
})
