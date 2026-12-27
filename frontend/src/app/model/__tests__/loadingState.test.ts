import { describe, expect, it } from 'vitest'
import { resolveGridStatus } from '../loadingState'

describe('grid status state', () => {
  const empty = { similarityActive: false, searching: false, itemCount: 0, isLoading: false }

  it('explains the cause of an empty view only after it settles', () => {
    expect(resolveGridStatus(empty).title).toBe('No images in this folder')
    expect(resolveGridStatus({ ...empty, filtersActive: true }).title).toBe('No images match these filters')
    expect(resolveGridStatus({ ...empty, similarityActive: true }).title).toBe('No similar images found')
    expect(resolveGridStatus({ ...empty, isFetching: true }).kind).toBe('loading')
    expect(resolveGridStatus({ ...empty, filteredCount: 2 }).kind).toBe('failed')
  })

  it('keeps old rows visible while a committed query is updating', () => {
    expect(resolveGridStatus({
      similarityActive: false,
      searching: false,
      itemCount: 24,
      isLoading: false,
      isFetching: true,
    })).toMatchObject({
      kind: 'updating',
      title: '',
      showCentered: false,
    })
  })

  it('reports unsupported and failed queries separately from empty results', () => {
    expect(resolveGridStatus({
      similarityActive: false,
      searching: false,
      itemCount: 0,
      isLoading: false,
      unavailableReason: 'Derived metric inputs are missing.',
    })).toMatchObject({
      kind: 'unsupported',
      title: 'This view is unavailable',
      showCentered: true,
    })

    expect(resolveGridStatus({
      similarityActive: false,
      searching: false,
      itemCount: 0,
      isLoading: false,
      isError: true,
    })).toMatchObject({
      kind: 'failed',
      title: 'Couldn’t load images',
      showCentered: true,
    })
  })

  it('distinguishes empty search results from initial loading', () => {
    expect(resolveGridStatus({
      similarityActive: false,
      searching: true,
      itemCount: 0,
      isLoading: false,
      filteredCount: 0,
    })).toMatchObject({
      kind: 'empty',
      message: 'Try a different filename, tag or note.',
    })
  })

  it('shows pending searches as loading instead of false empty', () => {
    expect(resolveGridStatus({
      similarityActive: false,
      searching: true,
      itemCount: 0,
      isLoading: true,
    })).toMatchObject({
      kind: 'loading',
      title: 'Loading images…',
    })
  })
})
