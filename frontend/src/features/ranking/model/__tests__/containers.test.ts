import { describe, expect, it } from 'vitest'
import { buildBoardState } from '../board'
import {
  dropIndex,
  findContainerForImage,
  itemsForContainer,
  parseContainerId,
  rankContainerId,
  rankIndexForContainerId,
  UNRANKED_CONTAINER_ID,
} from '../containers'

describe('ranking drag container helpers', () => {
  it('parses only valid ranking container ids', () => {
    expect(parseContainerId(UNRANKED_CONTAINER_ID, 3)).toBe(UNRANKED_CONTAINER_ID)
    expect(parseContainerId('rank-0', 3)).toBe(rankContainerId(0))
    expect(parseContainerId('rank-2', 3)).toBe(rankContainerId(2))
    expect(parseContainerId('rank-3', 3)).toBeNull()
    expect(parseContainerId('rank--1', 3)).toBeNull()
    expect(parseContainerId('image-a', 3)).toBeNull()
  })

  it('maps image ids and container ids back to board items', () => {
    const board = buildBoardState(
      ['a', 'b', 'c', 'd'],
      3,
      [['b'], ['d']],
    )

    expect(findContainerForImage(board, 'a')).toBe(UNRANKED_CONTAINER_ID)
    expect(findContainerForImage(board, 'b')).toBe(rankContainerId(0))
    expect(findContainerForImage(board, 'd')).toBe(rankContainerId(1))
    expect(findContainerForImage(board, 'z')).toBeNull()
    expect(itemsForContainer(board, UNRANKED_CONTAINER_ID)).toEqual(['a', 'c'])
    expect(itemsForContainer(board, rankContainerId(1))).toEqual(['d'])
    expect(rankIndexForContainerId(UNRANKED_CONTAINER_ID)).toBeNull()
    expect(rankIndexForContainerId(rankContainerId(2))).toBe(2)
  })
})

describe('ranking drop positions', () => {
  const items = ['a', 'b', 'c', 'd']
  const rect = (left: number, top: number) => ({ left, top, right: left + 80, bottom: top + 80 })
  const tray = new Map(items.map((id, i) => [id, rect(i % 2 * 100, Math.floor(i / 2) * 100)]))
  const ties = new Map(items.map((id, i) => [id, rect(0, i * 100 - 100)]))

  it('resolves a tray gap from either side and accounts for the removed source slot', () => {
    const gap = { x: 90, y: 40 }
    expect(dropIndex(UNRANKED_CONTAINER_ID, items, 'd', gap, tray)).toBe(1)
    expect(dropIndex(UNRANKED_CONTAINER_ID, items, 'a', gap, tray)).toBe(0)
    expect(dropIndex(UNRANKED_CONTAINER_ID, items, 'a', { x: 90, y: 140 }, tray)).toBe(2)
    expect(dropIndex(UNRANKED_CONTAINER_ID, items, 'd', { x: 40, y: 90 }, tray)).toBe(2)
  })

  it('uses the visible slots of a scrolled tie and the pointer side for incoming photos', () => {
    const insert = (id: string, y: number) => dropIndex(rankContainerId(0), items, id, { x: 20, y }, ties)
    expect(insert('new', 30)).toBe(1)
    expect(insert('new', 50)).toBe(2)
    expect(insert('new', 90)).toBe(2)
    expect(insert('d', 90)).toBe(2)
    expect(insert('b', 120)).toBe(2)
    expect(insert('new', 300)).toBe(4)
  })
})
