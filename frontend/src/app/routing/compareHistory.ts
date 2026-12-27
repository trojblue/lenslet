import { writeHistoryEntry } from './workspaceHistory'

// A comparison can include private paths. Keep it in this tab's history
// entry and leave the shareable folder URL untouched.
export type CompareEntry = {
  paths: string[]
  index: number
  loaded: number
}

export function readCompareEntry(state: { compare?: CompareEntry } | null = window.history.state): CompareEntry | null {
  const entry = state?.compare
  if (!entry || !Array.isArray(entry.paths) || entry.paths.length < 2) return null
  return entry
}

export function writeCompareEntry(compare: CompareEntry, replace: boolean): void {
  const { history } = window
  writeHistoryEntry({ localView: history.state?.localView, compare }, replace)
}
