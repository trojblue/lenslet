import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { BasicsSection } from '../BasicsSection'
import { NotesSection } from '../NotesSection'

const noop = () => {}
const section = {
  open: true,
  onToggle: noop,
  multi: false,
  onApplyConflict: noop,
  onKeepTheirs: noop,
  copiedField: null,
  onCopyInfo: noop,
}
const basics = {
  ...section, canWrite: false, canFindSimilar: false, star: null, onSelectStar: noop,
  currentItem: null, sourceValue: '', metricsExpanded: false,
  onToggleMetricsExpanded: noop, metricsPreviewLimit: 12,
}
const annotations = {
  ...section, readOnly: true, editorKey: '/one.jpg', notes: '', tags: '',
  onNotesChange: noop, onTagsChange: noop, onCommit: noop, showConflictBanner: false,
  retryingLoad: false, onRetryLoad: noop,
}

describe('Inspector rating recovery', () => {
  it('names both choices with their exact ratings, including a cleared rating', () => {
    const conflict = { v: 1 as const, version: 2, tags: [], notes: '', star: null, updated_at: '', updated_by: 'peer' }
    const html = renderToStaticMarkup(
      <BasicsSection {...basics} canWrite star={1} ratingReview={{ conflict }} />,
    )
    expect(html).toContain('Rating conflict.')
    expect(html).toContain('Keep mine<span>1 star</span>')
    expect(html).toContain('Keep theirs<span>Unrated</span>')
    expect(html).not.toMatch(/Retry|aria-pressed/)
  })

  it('offers retry and discard when there is no competing edit', () => {
    const html = renderToStaticMarkup(
      <BasicsSection {...basics} canWrite star={5} ratingReview={{ failed: true }} />,
    )
    expect(html).toContain('Save failed.')
    expect(html).toContain('Retry save<span>5 stars</span>')
    expect(html).toContain('Discard')
    expect(html).not.toMatch(/Keep theirs|Keep mine|Unrated|aria-pressed/)
  })

  it('directs blocked selections to the pending review instead of offering unusable stars', () => {
    const html = renderToStaticMarkup(
      <BasicsSection {...basics} canWrite multi mixedRatings onReviewEdits={noop} />,
    )
    expect(html).toContain('Mixed')
    expect(html).toContain('Review edits to rate')
    expect(html).not.toMatch(/aria-pressed|Clear rating|Unrated/)
  })
})

describe('Inspector annotation permissions', () => {
  it('shows a single rating and selectable copy actions in a shared read-only view', () => {
    const html = renderToStaticMarkup(<>
      <BasicsSection {...basics} star={4} />
      <NotesSection {...annotations} notes={'First\nSecond'} tags="low light" />
    </>)
    expect(html).toContain('>4<')
    expect(html).toContain(' stars</span>')
    expect(html).toContain('aria-label="Copy Notes"')
    expect(html).toContain('First\nSecond')
    expect(html).toContain('aria-label="Copy Tags"')
    expect(html).not.toMatch(/aria-pressed|<textarea|<input|aria-keyshortcuts/)
  })

  it('separates absent, mixed and shared annotations from literal text', () => {
    const empty = renderToStaticMarkup(<NotesSection {...annotations} sortableEnabled />)
    expect(renderToStaticMarkup(<BasicsSection {...basics} />)).toContain('Unrated')
    expect(empty).toContain('No notes or tags')
    expect(empty).toContain('Reorder Notes &amp; Tags')
    expect(empty).not.toMatch(/aria-expanded|inspector-section-body/)
    const mixed = renderToStaticMarkup(<>
      <BasicsSection {...basics} multi mixedRatings />
      <NotesSection {...annotations} multi mixedNotes mixedTags tags="sunset" />
    </>)
    expect(mixed.match(/>Mixed</g)).toHaveLength(2)
    expect(mixed).not.toContain('Copy Notes')
    expect(mixed).toContain('Copy Shared tags')
    expect(renderToStaticMarkup(<NotesSection {...annotations} notes="Mixed" />)).toContain('&quot;Mixed&quot;')
  })

  it('preserves a failed read and its retry instead of presenting empty fields', () => {
    const html = renderToStaticMarkup(<>
      <BasicsSection {...basics} ratingUnavailable />
      <NotesSection {...annotations} statusMessage="request failed" disabled />
    </>)
    expect(html).toContain('Unavailable')
    expect(html).toContain('role="alert"')
    expect(html).toContain('Retry loading')
    expect(html).not.toMatch(/No notes or tags|Unrated|<textarea|<input/)
  })

  it('keeps actual editors and recovery actions during temporary locks', () => {
    const html = renderToStaticMarkup(<>
      <BasicsSection {...basics} canWrite controlsDisabled star={3} />
      <NotesSection {...annotations} readOnly={false} disabled notes="My draft" tags="trial" />
    </>)
    expect(html.match(/aria-pressed=/g)).toHaveLength(5)
    expect(html).toMatch(/<textarea[^>]+disabled[^>]*>My draft/)
    expect(html).toMatch(/<input[^>]+disabled[^>]+value="trial"/)
    const conflict = renderToStaticMarkup(<NotesSection {...annotations} readOnly={false} showConflictBanner />)
    expect(conflict).toContain('Keep mine')
    expect(conflict).toContain('Keep theirs')
  })
})
