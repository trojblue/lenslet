import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ScoreProjectionStatus } from '../../../../lib/types'
import { BasicsSection } from '../BasicsSection'
import { NotesSection } from '../NotesSection'

const noop = () => {}
const section = {
  open: true,
  onToggle: noop,
  multi: false,
  readDecision: () => [],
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
  onEditorRemoved: noop,
  ...section, readOnly: true, editorKey: '/one.jpg', editing: false, notes: '', tags: '',
  onNotesChange: noop, onTagsChange: noop, onCommit: noop, showConflictBanner: false,
  retryingLoad: false, onRetryLoad: noop,
}

describe('Inspector sort values', () => {
  const photo = { path: '/one.jpg', size: 42, width: 8, height: 6, mime: 'image/jpeg' }

  it.each(['partial', '@derived/triage'])('pins only a confirmed missing %s without a copy action', key => {
    const render = (missing: boolean) => renderToStaticMarkup(
      <BasicsSection {...basics}
        currentItem={{ ...photo, metrics: { alignment: 0.9, other: null } }}
        activeMetric={{ key, missing }} metricDisplayNames={{ [key]: 'Triage' }}
        copiedField={`metric:${key}`}
      />,
    )
    expect(render(false)).not.toMatch(/Triage|Missing/)
    const html = render(true)
    expect(html).toContain(`data-inspector-row-id="metric:${key}" data-highlighted="true"`)
    expect(html).toContain('>Triage</bdi>')
    expect(html).toContain('>Missing</dd>')
    expect(html.indexOf('>Missing</dd>')).toBeLessThan(html.indexOf('Copy alignment'))
    expect(html).not.toMatch(/Copy Triage|Triage copied|metric:other/)
  })

  it('keeps a measured zero copyable within the preview limit', () => {
    const html = renderToStaticMarkup(
      <BasicsSection {...basics} metricsPreviewLimit={1}
        currentItem={{ ...photo, metrics: { alignment: 0.9, quality: 0 } }}
        activeMetric={{ key: 'quality', missing: false }}
      />,
    )
    expect(html).toContain('aria-label="Copy quality"')
    expect(html).toContain('>0</span>')
    expect(html).toContain('Show more')
    expect(html).not.toMatch(/Copy alignment|Missing/)
  })

  it('keeps an unresolved score distinct from a missing field and a retained value', () => {
    const key = '@derived/triage'
    const render = (status: ScoreProjectionStatus, value: number | null = null, sort = key) => renderToStaticMarkup(
      <BasicsSection {...basics}
        currentItem={{ ...photo, metrics: { alignment: 0.9, [key]: value } }}
        activeMetric={{ key: sort, missing: sort === key && value === null }}
        scoreProjection={{ key, status }} metricDisplayNames={{ [key]: 'Triage' }}
      />,
    )
    const pending = render('pending')
    expect(pending).toContain('aria-busy="true"')
    expect(pending).toContain('>—</dd>')
    expect(pending).not.toMatch(/Missing|Unavailable|Copy Triage/)
    const error = render('error', null, 'alignment')
    expect(error).toContain('>Unavailable</dd>')
    expect(error).toContain('aria-label="Copy alignment"')
    expect(error).not.toMatch(/Missing|Copy Triage|aria-busy/)
    const retained = render('pending', 0.3836440472988794)
    expect(retained).toContain('aria-label="Copy Triage"')
    expect(retained).toContain('>≈0.38364405</span>')
    expect(retained).toContain('aria-description="0.3836440472988794"')
    expect(retained).not.toMatch(/Missing|Unavailable|aria-busy/)
    const excluded = render('excluded', 0.3836440472988794)
    expect(excluded).toContain('>Outside results</dd>')
    expect(excluded).not.toMatch(/Missing|Copy Triage|0\.383644|aria-busy/)
  })
})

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
  it('describes both decisions with every affected field, including clears, outside the scrolling text', () => {
    const paths = ['/one', '/two']
    const html = renderToStaticMarkup(<NotesSection {...annotations} multi readOnly={false} showConflictBanner
      review={{ paths: ['/one'], selection: paths, remaining: 1, fields: { notes: '', tags: [], star: null },
        saved: { v: 1, version: 2, notes: 'Old note', tags: ['old'], star: 5, updated_at: '', updated_by: 'peer' } }}
    />)
    const summary = html.match(/id="([^"]+)" role="status" aria-atomic="true" class="notes-review-scope"/)
    expect(summary).toBeTruthy()
    expect(html).toContain('Notes, tags, and rating')
    expect(html).toContain('1 more edit')
    expect(html.split(`aria-describedby="${summary![1]}"`)).toHaveLength(3)
    expect(html.indexOf('Your rating')).toBeLessThan(html.indexOf('Your notes'))
  })

  it('shows the first difference in recovered notes without hiding the affected images', () => {
    const prefix = 'colour and lighting '.repeat(40)
    const paths = ['/one', '/two']
    const html = renderToStaticMarkup(<NotesSection {...annotations}
      multi readOnly={false} recovered showConflictBanner saveFailed
      review={{ paths, selection: paths, remaining: 0, fields: { notes: prefix + 'strong' },
        previous: { notes: prefix + 'soft', rating: undefined, tags: undefined } }}
    />)
    expect(html).toContain('strong')
    expect(html).toContain('soft')
    expect(html).not.toContain(prefix)
    expect(html).toContain('Show full text')
    expect(html).toContain('2 images')
    expect(html.match(/data-resolve-edit/g)).toHaveLength(2)
  })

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
