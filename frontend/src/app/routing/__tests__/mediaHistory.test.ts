import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMediaHistory } from '../mediaHistory'

afterEach(() => {
  vi.useRealTimers()
})

describe('media history', () => {
  it('saves ordinary steps immediately and keeps up with a long arrow hold', () => {
    vi.useFakeTimers()
    const history = createMediaHistory()
    const saved: number[] = []
    for (let index = 0; index < 500; index++) {
      history.schedule(() => saved.push(index))
      if (index < 10) expect(saved[saved.length - 1]).toBe(index)
      vi.advanceTimersByTime(20)
      expect(index - saved[saved.length - 1]).toBeLessThan(8)
    }
    vi.runAllTimers()
    expect(saved.length).toBeLessThan(90)
    expect(saved[saved.length - 1]).toBe(499)

    vi.advanceTimersByTime(2000)
    history.schedule(() => saved.push(500))
    expect(saved[saved.length - 1]).toBe(500)
  })

  it('saves the final correction on close and discards it after a browser traversal', () => {
    vi.useFakeTimers()
    const history = createMediaHistory()
    const save = vi.fn()
    for (let index = 0; index < 20; index++) history.schedule(() => save(index))
    expect(save).not.toHaveBeenCalledWith(19)
    history.flush()
    expect(save).toHaveBeenLastCalledWith(19)
    history.schedule(() => save(20))
    history.cancel()
    vi.runAllTimers()
    expect(save).toHaveBeenLastCalledWith(19)
    expect(save).toHaveBeenCalledTimes(11)
  })
})
