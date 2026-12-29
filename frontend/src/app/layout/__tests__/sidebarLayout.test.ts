import { describe, expect, it } from 'vitest'
import {
  LEFT_SIDEBAR_RAIL_WIDTH_PX,
  linksToResults,
  resolveLeftToolToggle,
  resolveSidebarHotkeyToggle,
  toggleLeftPanelContent,
} from '../sidebarLayout'
import { readSharedViewStateFromSearch } from '../../routing/viewStateUrl'

describe('sidebarLayout helpers', () => {
  it('distinguishes result links from explicit tools and their chosen fields', () => {
    const results = (url: string) => linksToResults(readSharedViewStateFromSearch(url))
    expect(results('?tool=metrics&metric=score&sort=builtin:row:asc')).toBe(false)
    expect(results('?tool=derived&filters=invalid&q=%20')).toBe(false)
    expect(results('?tool=metrics&q=prediction')).toBe(true)
    expect(results('?tool=metrics&sort=metric:asc:quality')).toBe(true)
    expect(results('?tool=derived&sort=metric:desc:@derived/score_v1')).toBe(true)
    const filters = JSON.stringify({ and: [{ metricRange: { key: 'score', max: 0.3 } }] })
    expect(results(`?tool=derived&filters=${encodeURIComponent(filters)}`)).toBe(true)
  })

  it('toggles left panel content for toolbar and hotkey handlers', () => {
    expect(toggleLeftPanelContent(true)).toBe(false)
    expect(toggleLeftPanelContent(false)).toBe(true)
  })

  it.each([
    { shortcut: 'Ctrl+B', altKey: false, expected: { leftContentOpen: false, rightOpen: true } },
    { shortcut: 'Ctrl+Alt+B', altKey: true, expected: { leftContentOpen: true, rightOpen: false } },
  ])('toggles only the requested panel for $shortcut', ({ altKey, expected }) => {
    expect(resolveSidebarHotkeyToggle({ leftContentOpen: true, rightOpen: true, altKey })).toEqual(expected)
  })

  it.each([
    { activeTool: 'folders', contentOpen: true, clickedTool: 'folders', open: false },
    { activeTool: 'metrics', contentOpen: false, clickedTool: 'metrics', open: true },
    { activeTool: 'folders', contentOpen: false, clickedTool: 'metrics', open: true },
    { activeTool: 'metrics', contentOpen: true, clickedTool: 'derived', open: true },
  ] as const)('clicks $clickedTool with $activeTool active and open=$contentOpen', ({ open, ...input }) => {
    expect(resolveLeftToolToggle(input)).toEqual({ nextTool: input.clickedTool, contentOpen: open })
  })

  it('keeps the rail width constant aligned with the responsive policy', () => {
    expect(LEFT_SIDEBAR_RAIL_WIDTH_PX).toBe(48)
  })
})
