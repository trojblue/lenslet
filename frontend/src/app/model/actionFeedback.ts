export type ActionFeedback = {
  kind: 'status' | 'error'
  message: string
  shortMessage?: string
  recovery?: { label: string; run: () => void }
}

export function retryFeedback(message: string, run: () => void): ActionFeedback {
  return { kind: 'error', message, recovery: { label: 'Retry', run } }
}

function errorMessage(error: unknown): string | null {
  if (error instanceof Error && error.message.trim()) return error.message.trim()
  if (typeof error === 'string' && error.trim()) return error.trim()
  return null
}

export function buildActionErrorMessage(action: string, error: unknown): string {
  const detail = errorMessage(error)
  if (!detail || detail === action) return action
  if (error instanceof Error && error.name === 'NotAllowedError') {
    return `${action}. Check the site permissions in your browser.`
  }
  if (detail === 'Failed to fetch' || detail === 'Load failed') {
    return `${action}. Check the connection and try again.`
  }
  return `${action}. ${detail}`
}
