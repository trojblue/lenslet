import type { ConnectionStatus } from '../api/client'
import type { SyncIndicatorState } from '../shared/ui/SyncIndicator'

export function deriveIndicatorState(connection: ConnectionStatus, degraded: boolean): SyncIndicatorState {
  if (connection === 'offline') return 'offline'
  if (degraded || connection === 'reconnecting') return 'unstable'
  return connection === 'live' ? 'live' : 'connecting'
}
