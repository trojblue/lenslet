// WebKit rejects more than 100 history changes in 10 seconds. Keep short
// runs immediate, then save only the latest step while a key is held.
// Leave room for other changes, such as filters and opening a new view.
const BURST = 10
const INTERVAL_MS = 140

export function createMediaHistory() {
  let nextWrite = -Infinity
  let pending: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  function cancel() {
    clearTimeout(timer)
    timer = undefined
    pending = undefined
  }

  function flush() {
    const write = pending
    cancel()
    if (!write) return
    // Idle time earns up to BURST immediate writes.
    const earliest = performance.now() - (BURST - 1) * INTERVAL_MS
    nextWrite = Math.max(earliest, nextWrite) + INTERVAL_MS
    write()
  }

  function schedule(write: () => void) {
    pending = write
    if (timer !== undefined) return
    const delay = nextWrite - performance.now()
    if (delay > 0) timer = setTimeout(flush, delay)
    else flush()
  }

  return { schedule, flush, cancel }
}
