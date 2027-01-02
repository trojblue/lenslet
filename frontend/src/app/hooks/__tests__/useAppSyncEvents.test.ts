import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBoundedRetryScheduler } from '../useAppSyncEvents'

afterEach(() => {
  vi.useRealTimers()
})

describe('persistence repair retry scheduling', () => {
  it('caps retries and resets after a successful repair', () => {
    vi.useFakeTimers()
    const retry = vi.fn()
    const scheduler = createBoundedRetryScheduler(retry, [10, 20])

    scheduler.schedule()
    scheduler.schedule()
    vi.advanceTimersByTime(10)
    expect(retry).toHaveBeenCalledTimes(1)
    scheduler.schedule()
    vi.advanceTimersByTime(20)
    expect(retry).toHaveBeenCalledTimes(2)
    scheduler.schedule()
    vi.runAllTimers()
    expect(retry).toHaveBeenCalledTimes(2)

    scheduler.reset()
    scheduler.schedule()
    vi.advanceTimersByTime(10)
    expect(retry).toHaveBeenCalledTimes(3)
  })
})
