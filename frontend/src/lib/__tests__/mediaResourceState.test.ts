import { describe, expect, it } from 'vitest'
import { FetchError } from '../fetcher'
import {
  browserDecodeMediaError,
  isAbortMediaError,
  mediaErrorFromUnknown,
  mediaErrorSummary,
  previewDecodeError,
  thumbnailDecodeError,
} from '../mediaResourceState'

describe('media resource error state', () => {
  it('keeps cancelled media requests out of visible retry errors', () => {
    const abort = new Error('request aborted')
    abort.name = 'AbortError'

    expect(isAbortMediaError(abort)).toBe(true)
    expect(mediaErrorFromUnknown(abort)).toMatchObject({
      category: 'aborted',
      retryable: false,
    })
  })

  it('offers retry when the server reports that its own transfer was cancelled', () => {
    const error = new FetchError(503, 'Upstream transfer aborted. Try again.', '/file')
    expect(isAbortMediaError(error)).toBe(false)
    expect(mediaErrorFromUnknown(error)).toMatchObject({
      category: 'read', status: 503, message: error.message, retryable: true,
    })
  })

  it('preserves typed backend media error categories from HTTP failures', () => {
    expect(mediaErrorFromUnknown(new FetchError(409, 'Conflict', '/file', { detail: 'image_column_changed' })))
      .toMatchObject({ category: 'image_column_changed', message: 'The image column changed.', retryable: true })
    expect(mediaErrorFromUnknown(new FetchError(409, 'Conflict', '/file')).category).toBe('unknown')
    expect(mediaErrorFromUnknown(new FetchError(403, 'remote source access denied', '/file'))).toMatchObject({
      category: 'permission',
      retryable: true,
      status: 403,
    })
    expect(mediaErrorFromUnknown(new FetchError(504, 'remote source timed out', '/file'))).toMatchObject({
      category: 'timeout',
      retryable: true,
    })
    expect(mediaErrorFromUnknown(new FetchError(422, 'failed to decode source image', '/thumb'))).toMatchObject({
      category: 'decode',
      retryable: false,
    })
  })

  it('explains browser and server decode failures and keeps temporary failures retryable', () => {
    const message = 'This file may be damaged or unsupported.'
    const failure = (status: number, detail: string) => mediaErrorFromUnknown(new FetchError(status, detail, '/thumb'))
    expect(mediaErrorSummary(browserDecodeMediaError())).toBe(message)
    expect(mediaErrorSummary(failure(422, 'failed to decode source image'))).toBe(message)
    expect(thumbnailDecodeError.retryable).toBe(true)
    expect(mediaErrorSummary(thumbnailDecodeError)).toBe('The thumbnail may be incomplete.')
    for (const detail of ['thumbnail_busy', 'preview_busy']) {
      const busy = failure(503, detail)
      expect(busy.retryable).toBe(true)
      expect(mediaErrorSummary(busy)).toBe('Try again in a moment.')
    }
    expect(mediaErrorSummary(failure(503, 'Storage unavailable.'))).toBe('Storage unavailable.')
  })

  it('suggests trying the original only for terminal preview decode errors', () => {
    const error = mediaErrorFromUnknown(new FetchError(422, 'failed to decode source image', '/preview'))
    expect(mediaErrorSummary(error, true)).toContain('Turn off “Use compressed previews” in Settings')
    expect(mediaErrorSummary(previewDecodeError, true)).toBe('The preview may be incomplete.')
  })

  it('formats concise media messages for user-facing overlays', () => {
    expect(mediaErrorSummary({
      category: 'remote_not_found',
      message: 'file not found',
      retryable: true,
    })).toBe('Remote source not found.')
    expect(mediaErrorSummary({
      category: 'permission',
      message: 'S3 authentication failed (InvalidAccessKeyId); the configured AWS access key ID is not recognized.',
      retryable: true,
    })).toContain('InvalidAccessKeyId')
  })
})
