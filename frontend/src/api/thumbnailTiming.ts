import { networkHints } from '../lib/networkHints'

const LONG_WAIT_MS = 90

export function permitsExtraTransfers() {
  const hints = networkHints()
  return hints?.saveData === false && hints.effectiveType === '4g'
}

// A long wait for the first byte is useful only when the link has spare
// bandwidth. Subtract the server's actual work so a cold decode or backed-up
// thumbnail queue cannot trigger more work. Keep no paths or timing history.
export function watchThumbnailTransfers(liveRemote: boolean, reportWork: (ms: number) => void) {
  if (typeof window === 'undefined' || !window.location?.origin || (!liveRemote && !permitsExtraTransfers())
    || typeof PerformanceObserver === 'undefined') return
  const prefix = window.location.origin + '/thumb?'
  let eligible = false
  let busy = false
  let count = 0
  let latency = 0
  let transfer = 0
  let bytes = 0
  let firstByte = Infinity
  let lastByte = 0

  function reset(allow: boolean) {
    eligible = allow
    count = latency = transfer = bytes = lastByte = 0
    firstByte = Infinity
  }

  function sample(entry: PerformanceResourceTiming, canExpand: boolean) {
    if (!entry.name.startsWith(prefix) || !entry.encodedBodySize) return
    if (!entry.transferSize || entry.transferSize < entry.encodedBodySize) {
      busy = false
      if (liveRemote) reportWork(0)
      return
    }
    if (!entry.requestStart) return
    const duration = (name: string) => entry.serverTiming?.find(metric => metric.name === name)?.duration ?? NaN
    const thumbnail = duration('thumbnail')
    const elapsed = entry.responseEnd - entry.requestStart
    if (liveRemote) reportWork(thumbnail >= 0.6 * elapsed ? thumbnail : 0)

    // Four source workers can occupy four of the five available HTTP/1.1
    // connections. Hold the fifth only when server work dominates the
    // transfer. Warm replies and network-bound reads restore throughput.
    busy = entry.nextHopProtocol === 'http/1.1' && thumbnail >= LONG_WAIT_MS
      && thumbnail >= 0.8 * elapsed
    if (!canExpand || (entry.nextHopProtocol !== 'h2' && entry.nextHopProtocol !== 'h3')) return reset(false)

    const queue = duration('queue')
    const serialize = duration('serialize')
    const work = thumbnail + queue + serialize
    if (!(thumbnail > 0 && queue >= 0 && serialize >= 0 && work <= 15)) return reset(false)

    const wait = entry.responseStart - entry.requestStart - work
    const body = entry.responseEnd - entry.responseStart
    if (!(wait >= LONG_WAIT_MS && body > 0 && body < wait)) return reset(false)
    latency += wait
    transfer += body
    bytes += entry.encodedBodySize
    firstByte = Math.min(firstByte, entry.responseStart)
    lastByte = Math.max(lastByte, entry.responseEnd)
    if (++count !== 6) return
    // Start above 6 Mbit/s per stream. Extra streams can overlap and
    // divide that rate. Keep them if the batch still exceeds 12 Mbit/s
    // over its wall time and most of the wait is still on the network.
    const sustained = eligible && bytes > 1500 * (lastByte - firstByte)
    reset(latency > 3 * transfer && (bytes > 750 * transfer || sustained))
  }

  try {
    const observer = new PerformanceObserver(list => {
      const canExpand = permitsExtraTransfers()
      if (!liveRemote && !canExpand) {
        busy = false
        return reset(false)
      }
      for (const entry of list.getEntriesByType('resource')) sample(entry as PerformanceResourceTiming, canExpand)
    })
    observer.observe({ type: 'resource' })
    return {
      setLiveRemote(connected: boolean) {
        liveRemote = connected
        busy = false
      },
      serverBound: () => busy,
      mayExpand() {
        if (eligible && !permitsExtraTransfers()) reset(false)
        return eligible
      },
      disconnect: () => observer.disconnect(),
    }
  } catch {
    // Resource timing is optional. The default budget works without it.
  }
}
