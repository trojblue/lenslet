import { FetchError, RETRY_LATER_MESSAGE } from './fetcher'

export type MediaResourceSource = 'direct' | 'blob' | 'proxy' | 'thumbnail' | 'hover'

export type MediaErrorCategory =
  | 'aborted'
  | 'local_not_found'
  | 'remote_not_found'
  | 'permission'
  | 'image_column_changed'
  | 'timeout'
  | 'too_large'
  | 'decode'
  | 'upstream'
  | 'read'
  | 'network'
  | 'direct_display'
  | 'unknown'

export type MediaResourceError = {
  category: MediaErrorCategory
  message: string
  status?: number
  retryable: boolean
}

export type BlobMediaResourceState = { identity?: string } & (
  | { status: 'idle' }
  | { status: 'loading'; requestId: number; source: MediaResourceSource }
  | { status: 'ready'; requestId: number; source: MediaResourceSource; url: string; blob: Blob }
  | { status: 'error'; requestId: number; error: MediaResourceError; retry: () => void }
  | { status: 'unsupported'; reason: string }
)

const DECODE_MESSAGE = 'This file may be damaged or unsupported.'

export function browserDecodeMediaError(): MediaResourceError {
  return {
    category: 'decode',
    message: DECODE_MESSAGE,
    retryable: false,
  }
}

// A display copy can be incomplete even when the original is intact.
export const previewDecodeError: MediaResourceError = {
  category: 'decode',
  message: 'The preview may be incomplete.',
  retryable: true,
}

export const thumbnailDecodeError: MediaResourceError = {
  category: 'decode',
  message: 'The thumbnail may be incomplete.',
  retryable: true,
}

export function isAbortMediaError(error: unknown): boolean {
  // A server can report a cancelled upstream transfer. That response
  // still needs an error and Retry for the active image.
  return !!error && typeof error === 'object' && 'name' in error && error.name === 'AbortError'
}

function categoryForFetchError(error: FetchError): MediaErrorCategory {
  if (error.imageColumnChanged) return 'image_column_changed'
  if (error.status === 403) return 'permission'
  if (error.status === 413) return 'too_large'
  if (error.status === 422) return 'decode'
  if (error.status === 504) return 'timeout'
  if (error.status === 502) return 'upstream'
  if (error.status === 404) {
    return error.message.toLowerCase().includes('remote') ? 'remote_not_found' : 'local_not_found'
  }
  if (error.status >= 500) return 'read'
  return 'unknown'
}

export function mediaErrorFromUnknown(
  error: unknown,
  fallbackMessage = 'Media failed to load.',
): MediaResourceError {
  if (isAbortMediaError(error)) {
    return {
      category: 'aborted',
      message: 'Media request was cancelled.',
      retryable: false,
    }
  }
  if (error instanceof FetchError) {
    const category = categoryForFetchError(error)
    return {
      category,
      status: error.status,
      message: error.message || fallbackMessage,
      retryable: category !== 'decode' && category !== 'too_large',
    }
  }
  if (error instanceof TypeError) {
    return {
      category: 'network',
      message: error.message || fallbackMessage,
      retryable: true,
    }
  }
  if (error instanceof Error) {
    return {
      category: 'unknown',
      message: error.message || fallbackMessage,
      retryable: true,
    }
  }
  return {
    category: 'unknown',
    message: fallbackMessage,
    retryable: true,
  }
}

export function mediaErrorSummary(error: MediaResourceError, compressedPreview = false): string {
  if (error.category === 'permission') return error.message || 'Permission denied.'
  if (error.category === 'timeout') return 'Remote source timed out.'
  if (error.category === 'decode') {
    if (error.retryable) return error.message
    return compressedPreview ? 'Turn off “Use compressed previews” in Settings to try the original.' : DECODE_MESSAGE
  }
  if (error.category === 'too_large') return 'This image exceeds the download size limit.'
  if (error.status === 503 && ['thumbnail_busy', 'preview_busy'].includes(error.message)) return RETRY_LATER_MESSAGE
  if (error.category === 'local_not_found') return 'File not found.'
  if (error.category === 'remote_not_found') return 'Remote source not found.'
  if (error.category === 'upstream') return 'Remote source failed.'
  if (error.category === 'network') return 'Network request failed.'
  return error.message
}
