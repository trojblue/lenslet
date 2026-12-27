export type GridStatusInput = {
  similarityActive: boolean
  searching: boolean
  filtersActive?: boolean
  itemCount: number
  isLoading: boolean
  isFetching?: boolean
  isError?: boolean
  unavailableReason?: string | null
  filteredCount?: number
}

export type GridStatusKind = 'ready' | 'loading' | 'updating' | 'empty' | 'failed' | 'unsupported'

export type GridStatus = {
  kind: GridStatusKind
  title: string
  message: string
  showCentered: boolean
}

export function resolveGridStatus(state: GridStatusInput): GridStatus {
  const showCentered = state.itemCount === 0
  const status = (kind: GridStatusKind, title: string, message = ''): GridStatus =>
    ({ kind, title, message, showCentered })

  if (state.unavailableReason) {
    return status('unsupported', 'This view is unavailable', state.unavailableReason)
  }
  if (state.isError) return status('failed', 'Couldn’t load images')
  if (state.isLoading || state.isFetching) {
    // The gallery overlay owns delayed progress. A temporary last row
    // would move the photos when a background refill finishes at the bottom.
    return showCentered ? status('loading', 'Loading images…') : status('updating', '')
  }
  if (!showCentered) return status('ready', '')

  if (state.filteredCount) return status('failed', 'Couldn’t load images')
  if (state.searching && state.filtersActive) return status('empty', 'No images match this search and filters')
  if (state.searching) return status('empty', 'No search results', 'Try a different filename, tag or note.')
  if (state.filtersActive) return status('empty', 'No images match these filters')
  if (state.similarityActive) return status('empty', 'No similar images found')
  return status('empty', 'No images in this folder')
}
