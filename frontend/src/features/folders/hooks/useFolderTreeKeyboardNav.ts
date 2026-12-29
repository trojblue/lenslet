import { useRef, useState, type FocusEvent, type KeyboardEvent } from 'react'
import { flushSync } from 'react-dom'
import type { TreeRow } from './useFolderTreeRows'

const ITEM = '.tree-row[role="treeitem"]'
const NAVIGATION = new Set(['Home', 'End', 'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'])

export function adjacentItem(rows: TreeRow[], index: number, key: string, pageSize = 1): number {
  const row = rows[index]
  if (key === 'ArrowRight') return rows[index + 1]?.depth > row.depth ? index + 1 : -1
  if (key === 'PageUp' && index - pageSize <= 0) key = 'Home'
  if (key === 'PageDown' && index + pageSize >= rows.length - 1) key = 'End'
  const direction = key === 'ArrowDown' || key === 'Home' || key === 'PageDown' ? 1 : -1
  const step = key === 'PageUp' || key === 'PageDown' ? pageSize : 1
  const from = key === 'Home' ? 0 : key === 'End' ? rows.length - 1 : index + direction * step
  for (let i = from; i >= 0 && i < rows.length; i += direction) {
    if (rows[i].kind === 'status') continue
    if (key !== 'ArrowLeft' || rows[i].depth < row.depth) return i
  }
  return -1
}

type Search = { prefix: string; time: number }

export function findByPrefix(rows: TreeRow[], index: number, search: Search, key: string, time: number): number {
  const letter = key.toLocaleLowerCase()
  const previous = time - search.time < 500 ? search.prefix : ''
  search.time = time
  // Try the complete name first, including repeated digits and spaces.
  // If it doesn't match, a repeated letter cycles through the next siblings.
  function match(prefix: string, offset: number) {
    for (let i = offset; i < rows.length + offset; i++) {
      const next = (index + i) % rows.length
      const row = rows[next]
      if (row.kind === 'folder' && row.label.toLocaleLowerCase().startsWith(prefix)) return next
    }
    return -1
  }
  if (previous) {
    search.prefix = previous + letter
    const next = match(search.prefix, 0)
    if (next >= 0) return next
  }
  search.prefix = letter.trim()
  return search.prefix ? match(search.prefix, 1) : -1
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
    setFocusedPath(null)
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
    const row = event.target
    if (!(row instanceof HTMLElement) || !row.matches(ITEM)) return
    const { key } = event
    if (key === 'Shift') return
    const expanded = row.getAttribute('aria-expanded')
    if (key.length !== 1) search.current.prefix = ''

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

    if (key !== 'Enter' && key.length !== 1 && !NAVIGATION.has(key)) return
    event.preventDefault()
    const index = Number(row.dataset.index)
    if (key === 'ArrowRight' && rows[index + 1]?.kind === 'status') {
      const status = row.nextElementSibling
      if (status?.matches('.tree-child-state')) status.querySelector('button')?.focus()
      return
    }
    const match = key.length === 1 ? findByPrefix(rows, index, search.current, key, event.timeStamp) : null
    if (key === 'Enter' || (key === ' ' && match === -1)) {
      if (!event.repeat) row.click()
      return
    }
    const viewport = event.currentTarget.parentElement
    if (!viewport) return
    const paging = key === 'PageUp' || key === 'PageDown'
    const pageSize = paging ? Math.max(1, Math.floor(viewport.clientHeight / row.offsetHeight) - 1) : 1
    const next = match ?? adjacentItem(rows, index, key, pageSize)
    if (next < 0) return
    const selector = `[data-index="${next}"]`
    let target = event.currentTarget.querySelector<HTMLElement>(selector)
    // Pin an offscreen target before moving keyboard focus to it.
    if (!target) {
      flushSync(() => setFocusedPath(rows[next].path))
      target = event.currentTarget.querySelector<HTMLElement>(selector)
    }
    if (!target) return
    // Native focus can recenter a list by half a page on a single arrow.
    if (paging) viewport.scrollTop += target.offsetTop - row.offsetTop
    target.focus({ preventScroll: true })
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }

  return { focusedPath, onFocus, onBlur, onKeyDown }
}
