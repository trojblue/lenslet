import type { SyncIndicatorState } from '../shared/ui/SyncIndicator'

export type IndicatorStateOptions = {
  isOffline: boolean
  isUnstable: boolean
  recentEditActive: boolean
}

export function deriveIndicatorState(options: IndicatorStateOptions): SyncIndicatorState {
  if (options.isOffline) return 'offline'
  if (options.isUnstable) return 'unstable'
  if (options.recentEditActive) return 'recent'
  return 'live'
}
