import type { ViewState } from '../../lib/types'
import { metricSortKeys } from '../../lib/sort'
import { RESPONSIVE_LAYOUT_CONSTANTS } from './responsiveLayoutPolicy'

export const LEFT_SIDEBAR_RAIL_WIDTH_PX = RESPONSIVE_LAYOUT_CONSTANTS.leftRailWidth

export type LeftTool = 'folders' | 'metrics' | 'derived'

// A shared tab remembers the editor to reopen. Only a temporary pane would
// cover the results, so a docked tab can still open alongside the images.
export function linksToResults({ query, viewState }: { query: string; viewState: ViewState }): boolean {
  return !!query.trim() || viewState.filters.and.length > 0 || metricSortKeys(viewState.sort).length > 0
}

export function toggleLeftPanelContent(open: boolean): boolean {
  return !open
}

export function resolveLeftToolToggle({
  activeTool,
  contentOpen,
  clickedTool,
}: {
  activeTool: LeftTool
  contentOpen: boolean
  clickedTool: LeftTool
}) {
  return {
    nextTool: clickedTool,
    contentOpen: clickedTool !== activeTool || !contentOpen,
  }
}

export function resolveSidebarHotkeyToggle({
  leftContentOpen,
  rightOpen,
  altKey,
}: {
  leftContentOpen: boolean
  rightOpen: boolean
  altKey: boolean
}) {
  return altKey
    ? { leftContentOpen, rightOpen: !rightOpen }
    : { leftContentOpen: toggleLeftPanelContent(leftContentOpen), rightOpen }
}
