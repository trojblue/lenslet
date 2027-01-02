import { afterEach, describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { persistenceStatus } from '../../../api/__tests__/sidecars'
import { labelPersistenceTracker } from '../../../api/labelPersistence'
import SyncIndicator from '../SyncIndicator'

const BASE_PROPS = {
  state: 'live' as const,
  reviewAfter: 0,
  readOnly: false,
  hasDraft: false,
  connectionLabel: 'Connected',
  recentTouches: [{ path: '/sample.jpg', ts: 3000 }],
  isNarrow: false,
}

describe('SyncIndicator stable text slots', () => {
  afterEach(() => labelPersistenceTracker.reset())

  it('keeps a failed write discoverable while another person is present and typing resumes', () => {
    labelPersistenceTracker.observeStatus({ ...persistenceStatus('first', 0, 'failed'), error: 'Review this edit' })
    const html = renderToStaticMarkup(
      <SyncIndicator
        {...BASE_PROPS}
        state="unstable"
        hasDraft
        viewerCount={2}
      />,
    )

    expect(html).toContain('aria-label="Sync status, Review this edit, Connected, 2 viewing with edit access"')
    expect(html).toContain('sync-state-unstable')
    expect(html).toContain('data-active="false"')
  })

  it('keeps the viewer count beside people when recent edits take priority', () => {
    const recent = renderToStaticMarkup(<SyncIndicator {...BASE_PROPS} viewerCount={3} />)
    const compact = renderToStaticMarkup(<SyncIndicator {...BASE_PROPS} viewerCount={3} isNarrow />)
    expect(recent).toContain('3 viewing with edit access, Recent edits')
    expect(recent).toContain('lucide-users-round sync-state-recent')
    expect(compact).toContain('lucide-history sync-state-recent')
    expect(compact).not.toContain('sync-indicator-count')
  })

  it('reserves the draft slot when saved', () => {
    const html = renderToStaticMarkup(<SyncIndicator {...BASE_PROPS} />)

    expect(html).toContain('class="sync-indicator-local"')
    expect(html).toContain('data-active="false"')
    expect(html).toContain('Sync status, Saved, Connected')
  })

  it('never calls a local draft saved, including in a narrow window', () => {
    const html = renderToStaticMarkup(<SyncIndicator {...BASE_PROPS} hasDraft />)
    const narrow = renderToStaticMarkup(<SyncIndicator {...BASE_PROPS} hasDraft isNarrow />)

    expect(html).toContain('Sync status, Unsaved changes, Connected')
    expect(html).toContain('data-active="true"')
    expect(narrow).toContain('Sync status, Unsaved changes, Connected')
    expect(narrow).toContain('sync-state-editing')
  })

  it('announces the permission and retains the connection warning', () => {
    const html = renderToStaticMarkup(
      <SyncIndicator {...BASE_PROPS} readOnly state="offline" connectionLabel="Offline" />,
    )
    expect(html).toContain('Sync status, Read-only, Offline')
    expect(html).toContain('sync-state-offline')
    expect(html).toContain('class="sync-permission">Read-only</span>')
  })

  it('keeps read-only access clear while another reviewer saves', () => {
    labelPersistenceTracker.observeStatus(persistenceStatus('first', 0, 'pending'))
    expect(renderToStaticMarkup(<SyncIndicator {...BASE_PROPS} />)).toContain('Sync status, Saving…')
    const html = renderToStaticMarkup(
      <SyncIndicator {...BASE_PROPS} readOnly viewerCount={2} />,
    )
    expect(html).toContain('aria-label="Sync status, Read-only, Connected"')
    expect(html).not.toContain('Saving')
    expect(html).not.toContain('viewing')
    labelPersistenceTracker.observeStatus(persistenceStatus('first', 1))
    expect(renderToStaticMarkup(<SyncIndicator {...BASE_PROPS} />)).toContain('Sync status, Saved, Connected')
  })
})
