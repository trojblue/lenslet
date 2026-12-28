import { describe, expect, it } from 'vitest'
import { deriveIndicatorState } from '../presenceUi'

describe('deriveIndicatorState', () => {
  it('prioritizes offline over every other signal', () => {
    expect(deriveIndicatorState({
      isOffline: true,
      isUnstable: true,
      recentEditActive: true,
    })).toBe('offline')
  })

  it('prioritizes unstable over recent when online', () => {
    expect(deriveIndicatorState({
      isOffline: false,
      isUnstable: true,
      recentEditActive: true,
    })).toBe('unstable')
  })

  it('shows recent edits when the connection is stable', () => {
    expect(deriveIndicatorState({
      isOffline: false,
      isUnstable: false,
      recentEditActive: true,
    })).toBe('recent')
  })

  it('returns to live after the last edit', () => {
    expect(deriveIndicatorState({
      isOffline: false,
      isUnstable: false,
      recentEditActive: false,
    })).toBe('live')
  })
})
