import { useRef, useState, type FocusEvent, type KeyboardEvent } from 'react'
import { flushSync } from 'react-dom'
import type { TreeRow } from './useFolderTreeRows'

const ITEM = '.tree-row[role="treeitem"]'
const NAVIGATION = new Set(['Home', 'End', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'])

function adjacentItem(rows: TreeRow[], index: number, key: string): number {
  const row = rows[index]
  if (key === 'ArrowRight') return rows[index + 1]?.depth > row.depth ? index + 1 : -1
  const direction = key === 'ArrowDown' || key === 'Home' ? 1 : -1
  const from = key === 'Home' ? 0 : key === 'End' ? rows.length - 1 : index + direction
  for (let i = from; i >= 0 && i < rows.length; i += direction) {
    if (rows[i].kind === 'status') continue
    if (key !== 'ArrowLeft' || rows[i].depth < row.depth) return i
  }
  return -1
}

type Search = { prefix: string; time: number }

function findByPrefix(rows: TreeRow[], index: number, search: Search, key: string, time: number): number {
  const letter = key.toLocaleLowerCase()
  const extend = time - search.time < 500 && search.prefix && search.prefix !== letter
  search.prefix = extend ? search.prefix + letter : letter
  search.time = time
  // Start at the current item only when refining a partial match.
  for (let i = extend ? 0 : 1; i < rows.length; i++) {
    const next = (index + i) % rows.length
    const row = rows[next]
    if (row.kind === 'folder' && row.label.toLocaleLowerCase().startsWith(search.prefix)) return next
  }
  return -1
}

export function useFolderTreeKeyboardNav(rows: TreeRow[]) {
  const [focusedPath, setFocusedPath] = useState<string | null>(null)
  const search = useRef({ prefix: '', time: 0 })

  function onFocus(event: FocusEvent<HTMLDivElement>) {
    const path = event.target.closest<HTMLElement>(ITEM)?.dataset.path
    if (path) setFocusedPath(path)
  }

  function onBlur(event: FocusEvent<HTMLDivElement>) {
    if (event.currentTarget.contains(event.relatedTarget)) return
    search.current.prefix = ''
    // The actions menu restores focus to its opener on dismissal.
    if (!event.relatedTarget?.closest('[role="menu"]')) setFocusedPath(null)
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
    const row = event.target
    if (!(row instanceof HTMLElement) || !row.matches(ITEM)) return
    const { key } = event
    const expanded = row.getAttribute('aria-expanded')
    if (key.length !== 1) search.current.prefix = ''

    if (key === 'Enter' || key === ' ') {
      event.preventDefault()
      if (!event.repeat) row.click()
      return
    }
    if (key === 'ContextMenu' || (event.shiftKey && key === 'F10')) {
      const actions = row.querySelector<HTMLButtonElement>('button.tree-row-action-btn')
      if (actions) {
        event.preventDefault()
        actions.click()
      }
      return
    }
    if ((key === 'ArrowRight' && expanded === 'false') || (key === 'ArrowLeft' && expanded === 'true')) {
      event.preventDefault()
      row.querySelector<HTMLButtonElement>('.tree-expand-btn')?.click()
      return
    }

    if (key.length !== 1 && !NAVIGATION.has(key)) return
    event.preventDefault()
    const index = Number(row.dataset.index)
    if (key === 'ArrowRight' && rows[index + 1]?.kind === 'status') {
      const status = row.nextElementSibling
      if (status?.matches('.tree-child-state')) status.querySelector('button')?.focus()
      return
    }
    const next = key.length === 1
      ? findByPrefix(rows, index, search.current, key, event.timeStamp)
      : adjacentItem(rows, index, key)
    if (next < 0) return
    const selector = `[data-index="${next}"]`
    let target = event.currentTarget.querySelector<HTMLElement>(selector)
    // Pin an offscreen target before moving keyboard focus to it.
    if (!target) {
      flushSync(() => setFocusedPath(rows[next].path))
      target = event.currentTarget.querySelector<HTMLElement>(selector)
    }
    target?.focus()
  }

  return { focusedPath, onFocus, onBlur, onKeyDown }
}
