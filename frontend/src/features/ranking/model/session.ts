import { portableImageNames } from '../imageLabels'
import { buildBoardState, isBoardComplete, serializeRanks, type RankingBoardState } from './board'
import type {
  RankingDatasetResponse,
  RankingExportEntry,
  RankingInstance,
} from '../types'

export type SaveStatus = 'idle' | 'saving' | 'saved' | 'error' | 'conflict'

export type InstanceSession = {
  board: RankingBoardState
  beforeAdvance?: RankingBoardState
  startedAt: string | null
  saveStatus: SaveStatus
  saveSeq: number
  conflict?: RankingExportEntry | null
}

export function hasPendingRanks(session: InstanceSession): boolean {
  return session.saveStatus !== 'idle' && session.saveStatus !== 'saved'
}

export function pendingRankChanges(instance: RankingInstance, session: InstanceSession) {
  if (!hasPendingRanks(session)) return []
  return [{
    instance_id: instance.instance_id,
    ...serializeRanks(session.board),
    image_names: portableImageNames(instance),
  }]
}

export function clampInstanceIndex(index: number, total: number): number {
  if (total <= 0) return 0
  if (index < 0) return 0
  if (index >= total) return total - 1
  return index
}

export function canNavigatePrev(index: number): boolean {
  return index > 0
}

export function canNavigateNext(
  currentIndex: number,
  totalInstances: number,
  session: InstanceSession | null | undefined,
): boolean {
  if (!session) return false
  if (currentIndex >= totalInstances - 1) return false
  return isBoardComplete(session.board)
}

export function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const parsed = Date.parse(value)
  return Number.isFinite(parsed)
}

function normalizeSavedRanks(entry: RankingExportEntry | undefined, maxRanks: number): string[][] | null {
  const raw = entry?.final_ranks
  if (!Array.isArray(raw)) return null
  const groups: string[][] = []
  for (const group of raw) {
    if (!Array.isArray(group)) continue
    const valid = group.filter((value): value is string => typeof value === 'string')
    if (valid.length > 0) {
      groups.push(valid)
    }
  }
  const positions = entry?.rank_positions
  if (!positions || positions.length !== groups.length) return groups
  const columns: string[][] = Array.from({ length: maxRanks }, () => [])
  for (const [index, rank] of positions.entries()) {
    if (!Number.isInteger(rank) || rank <= (positions[index - 1] ?? 0) || rank > maxRanks) return groups
    columns[rank - 1] = groups[index]
  }
  return columns
}

function sequence(entry?: RankingExportEntry | null): number {
  const seq = entry?.save_seq
  return typeof seq === 'number' && Number.isSafeInteger(seq) && seq > 0 ? seq : 0
}

export function buildSession(instance: RankingInstance, saved?: RankingExportEntry | null): InstanceSession {
  const imageIds = instance.images.map((image) => image.image_id)
  return {
    board: buildBoardState(imageIds, instance.max_ranks, normalizeSavedRanks(saved ?? undefined, instance.max_ranks)),
    startedAt: isValidIsoTimestamp(saved?.started_at) ? saved.started_at : null,
    saveSeq: sequence(saved),
    saveStatus: saved ? 'saved' : 'idle',
  }
}

export function buildInitialSessions(
  dataset: RankingDatasetResponse,
  exported: RankingExportEntry[],
): Record<string, InstanceSession> {
  const latest = new Map<string, RankingExportEntry>()
  for (const entry of exported) {
    if (!entry || typeof entry.instance_id !== 'string') continue
    if (sequence(entry) >= sequence(latest.get(entry.instance_id))) latest.set(entry.instance_id, entry)
  }
  return Object.fromEntries(dataset.instances.map((instance) => [
    instance.instance_id,
    buildSession(instance, latest.get(instance.instance_id)),
  ]))
}

export function computeDurationMs(startedAt: string, nowMs: number = Date.now()): number {
  const startMs = Date.parse(startedAt)
  if (!Number.isFinite(startMs)) return 0
  return Math.max(0, Math.trunc(nowMs - startMs))
}
