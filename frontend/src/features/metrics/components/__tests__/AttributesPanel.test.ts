import { afterEach, describe, expect, it, vi } from 'vitest'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import AttributesPanel, {
  commitTextDraft,
  parseDimensionDraft,
  scheduleCommittedText,
} from '../AttributesPanel'
import { projectFilterDraft } from '../../hooks/useFilterDraft'

describe('committed attribute text', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('coalesces ten rapid draft changes into one idle commit', () => {
    vi.useFakeTimers()
    const commit = vi.fn()
    let cancel = () => {}

    for (let index = 0; index < 10; index += 1) {
      cancel()
      cancel = scheduleCommittedText(commit, 250)
      vi.advanceTimersByTime(20)
    }

    expect(commit).not.toHaveBeenCalled()
    vi.advanceTimersByTime(250)
    expect(commit).toHaveBeenCalledTimes(1)
  })

  it('cancels an idle commit when the input unmounts', () => {
    vi.useFakeTimers()
    const commit = vi.fn()
    const cancel = scheduleCommittedText(commit, 250)

    cancel()
    vi.runAllTimers()

    expect(commit).not.toHaveBeenCalled()
  })

  it('retires a normalized draft after one debounced commit', () => {
    vi.useFakeTimers()
    const commit = vi.fn()
    let activeDraft: string | null = ' draft '
    const runCommit = () => {
      activeDraft = commitTextDraft(activeDraft, 'draft', commit)
    }

    scheduleCommittedText(runCommit, 250)
    vi.advanceTimersByTime(250)
    expect(commit).toHaveBeenCalledOnce()
    expect(commit).toHaveBeenCalledWith(' draft ')
    expect(activeDraft).toBeNull()

    scheduleCommittedText(runCommit, 250)
    vi.advanceTimersByTime(250)
    expect(commit).toHaveBeenCalledOnce()
  })
})

describe('committed dimension inputs', () => {
  it('accepts complete non-negative values and treats empty as clear', () => {
    expect(parseDimensionDraft('900')).toBe(900)
    expect(parseDimensionDraft(' 0 ')).toBe(0)
    expect(parseDimensionDraft('')).toBeNull()
    expect(parseDimensionDraft('   ')).toBeNull()
  })

  it('rejects invalid drafts instead of applying them', () => {
    expect(parseDimensionDraft('-1')).toBeUndefined()
    expect(parseDimensionDraft('pixels')).toBeUndefined()
    expect(parseDimensionDraft('Infinity')).toBeUndefined()
  })
})

describe('attribute operator controls', () => {
  it('shows selected and unselected rating icons without relying on symbol fonts', () => {
    const html = renderToStaticMarkup(React.createElement(AttributesPanel, {
      filters: { and: [{ starsIn: { values: [5] } }, { starsNotIn: { values: [1] } }] },
      onChangeFilters: () => {},
    }))
    const ratings = html.match(/<button[^>]+aria-label="(?:Include|Exclude) [1-5] stars?"[^>]*>.*?<\/button>/g)
    expect(ratings).toHaveLength(10)
    for (const button of ratings ?? []) {
      const selected = button.includes('Include 5 stars') || button.includes('Exclude 1 star')
      expect(button).toContain(`aria-pressed="${selected}"`)
      expect(button).toContain(`fill="${selected ? 'currentColor' : 'none'}"`)
      expect(button).toMatch(/<svg[^>]+aria-hidden="true"/)
    }
  })

  it('projects external filter identity synchronously while preserving same-identity drafts', () => {
    expect(projectFilterDraft('<', '<:10', null)).toBe('<')
    expect(projectFilterDraft('<', '<:10', {
      filterIdentity: '<:10',
      value: '>=',
    })).toBe('>=')
    expect(projectFilterDraft('>', '>:20', {
      filterIdentity: '<:10',
      value: '>=',
    })).toBe('>')
    expect(projectFilterDraft('', 'none', { filterIdentity: null, value: '720' })).toBe('720')
  })

  it('uses app-owned dropdowns for width and height while leaving date inputs native', () => {
    const html = renderToStaticMarkup(React.createElement(AttributesPanel, {
      filters: { and: [] },
      onChangeFilters: () => {},
    }))

    expect(html).toContain('aria-label="Width operator &gt;="')
    expect(html).toContain('aria-label="Height operator &gt;="')
    expect(html).toContain('aria-label="Width pixels"')
    expect(html).toContain('aria-label="Height pixels"')
    expect(html).not.toContain('<select')
    expect(html.match(/type="date"/g)).toHaveLength(2)
  })
})
