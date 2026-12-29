import type {
  AcceptedEventIdentity,
  LabelPersistenceState,
  SidecarMutationResponse,
} from '../lib/types'

export type LabelPersistenceSnapshot = {
  state: 'saved' | 'saving' | 'failed'
  pendingCount: number
  bootEpoch: string | null
  durableEventId: number
  restored: ReadonlyMap<string, number>
  error: string | null
}

export type LabelPersistenceRepair = {
  path: string
  token: number
}

export type LabelPersistenceStatusSource = 'sync' | 'health' | 'event'

const refreshListeners = new Set<() => void>()

export function requestLabelPersistenceRefresh(): void {
  for (const listener of refreshListeners) listener()
}

export function subscribeLabelPersistenceRefresh(listener: () => void): () => void {
  refreshListeners.add(listener)
  return () => refreshListeners.delete(listener)
}

export class LabelPersistenceTracker {
  // Both collections belong to bootEpoch. A restart moves every outstanding
  // path into repairs before the new server can reuse event numbers.
  private readonly pending = new Map<number, string>()
  private readonly uncertain = new Set<string>()
  private readonly repairs = new Map<string, number>()
  private readonly retiredEpochs = new Set<string>()
  private readonly listeners = new Set<(snapshot: LabelPersistenceSnapshot) => void>()
  private bootEpoch: string | null = null
  private durableEventId = 0
  private workspacePending = 0
  private restored: ReadonlyMap<string, number> = new Map()
  private error: string | null = null
  private repairSequence = 0

  // A reload can interrupt the wait between a local PATCH and its durable
  // watermark. Restore the wait, never the write. A new epoch will request
  // the same path repair as a restart while the tab stayed open.
  restorePending(path: string, epoch: string, eventId: number | null): void {
    this.bootEpoch ??= epoch
    if (this.bootEpoch !== epoch) this.addRepair(path)
    else if (eventId === null) this.uncertain.add(path)
    else if (eventId > this.durableEventId) this.pending.set(eventId, path)
    this.notify()
  }

  observeMutation(path: string, response: SidecarMutationResponse): void {
    const { accepted_event: accepted, durable_watermark: watermark, persistence } = response
    if (accepted) return this.observeAccepted(path, accepted, persistence, watermark)

    this.bootEpoch ??= watermark.boot_epoch
    if (this.bootEpoch !== watermark.boot_epoch) {
      this.addRepair(path)
      requestLabelPersistenceRefresh()
    } else if (persistence === 'pending') {
      this.uncertain.add(path)
    } else {
      this.uncertain.delete(path)
    }
    this.notify()
  }

  // Unchanged PATCHes have no event ID and share the workspace's pending
  // status. One read after the queue drains covers every unresolved path.
  confirmPendingNoops(): void {
    if (this.uncertain.size) requestLabelPersistenceRefresh()
  }

  observeAccepted(
    path: string,
    accepted: AcceptedEventIdentity,
    _persistence: 'pending' | 'saved',
    watermark: AcceptedEventIdentity,
  ): void {
    this.bootEpoch ??= accepted.boot_epoch
    if (accepted.boot_epoch !== this.bootEpoch || this.retiredEpochs.has(accepted.boot_epoch)) {
      this.addRepair(path)
      requestLabelPersistenceRefresh()
      this.notify()
      return
    }
    if (watermark.boot_epoch === this.bootEpoch) {
      this.durableEventId = Math.max(this.durableEventId, watermark.event_id)
    }
    if (accepted.event_id > this.durableEventId) this.pending.set(accepted.event_id, path)
    this.notify()
  }

  observeStatus(
    status: LabelPersistenceState,
    source: LabelPersistenceStatusSource = 'sync',
  ): LabelPersistenceRepair[] {
    const previousEpoch = this.bootEpoch
    const restart = previousEpoch !== null && previousEpoch !== status.boot_epoch
    const unconfirmedRestart = restart && (source !== 'sync' || this.retiredEpochs.has(status.boot_epoch))
    const unconfirmedRecovery = this.error !== null && status.state !== 'failed' && source !== 'sync'
    if (unconfirmedRestart || unconfirmedRecovery) {
      requestLabelPersistenceRefresh()
      return this.pendingRepairs()
    }
    if (restart) {
      this.retireEpoch(previousEpoch)
      for (const path of this.pending.values()) this.addRepair(path)
      for (const path of this.uncertain) this.addRepair(path)
      this.pending.clear()
      this.uncertain.clear()
      this.durableEventId = 0
      this.workspacePending = 0
      this.restored = new Map()
    }
    // Only /sync/state attests to the records re-synced at startup.
    // Neither a live watermark nor a photo revision spans server boots.
    if (source === 'sync' && status.restored_watermarks) {
      this.restored = new Map(status.restored_watermarks.map(entry => [entry.boot_epoch, entry.event_id]))
    }
    this.bootEpoch = status.boot_epoch
    // A new tab can read annotations whose events predate its replay cursor.
    // Only a current writer report can describe that batch. It gives us no
    // paths to recover if the server restarts.
    if (status.durable_watermark.event_id >= this.durableEventId) {
      this.durableEventId = status.durable_watermark.event_id
      this.workspacePending = status.enabled ? status.pending_count : 0
    }
    for (const id of this.pending.keys()) {
      if (id <= status.durable_watermark.event_id) this.pending.delete(id)
    }
    if (status.state === 'saved' && status.pending_count === 0) this.uncertain.clear()
    this.error = status.state === 'failed'
      ? status.error || 'Label storage is unavailable. Retry after storage recovers.'
      : null
    if (status.state === 'failed' && source !== 'sync') {
      requestLabelPersistenceRefresh()
    }
    this.notify()
    return this.pendingRepairs()
  }

  private pendingRepairs(): LabelPersistenceRepair[] {
    return Array.from(this.repairs, ([path, token]) => ({ path, token }))
  }

  acknowledgeRepairs(repairs: readonly LabelPersistenceRepair[]): void {
    let changed = false
    for (const repair of repairs) {
      if (this.repairs.get(repair.path) !== repair.token) continue
      changed = this.repairs.delete(repair.path) || changed
    }
    if (changed) this.notify()
  }

  snapshot(): LabelPersistenceSnapshot {
    // The writer's count and our observed events can cover the same edits.
    const pendingCount = Math.max(this.workspacePending, this.pending.size + this.uncertain.size) + this.repairs.size
    return {
      state: this.error ? 'failed' : pendingCount ? 'saving' : 'saved',
      pendingCount,
      bootEpoch: this.bootEpoch,
      durableEventId: this.durableEventId,
      restored: this.restored,
      error: this.error,
    }
  }

  subscribe(listener: (snapshot: LabelPersistenceSnapshot) => void): () => void {
    this.listeners.add(listener)
    listener(this.snapshot())
    return () => this.listeners.delete(listener)
  }

  reset(): void {
    this.pending.clear()
    this.uncertain.clear()
    this.repairs.clear()
    this.bootEpoch = null
    this.durableEventId = 0
    this.workspacePending = 0
    this.restored = new Map()
    this.error = null
    this.repairSequence = 0
    this.retiredEpochs.clear()
    this.notify()
  }

  private addRepair(path: string): void {
    this.repairSequence += 1
    this.repairs.set(path, this.repairSequence)
  }

  private retireEpoch(bootEpoch: string): void {
    this.retiredEpochs.add(bootEpoch)
    while (this.retiredEpochs.size > 8) {
      const oldest = this.retiredEpochs.values().next().value as string | undefined
      if (oldest === undefined) break
      this.retiredEpochs.delete(oldest)
    }
  }

  private notify(): void {
    const snapshot = this.snapshot()
    for (const listener of this.listeners) listener(snapshot)
  }
}

export const labelPersistenceTracker = new LabelPersistenceTracker()
