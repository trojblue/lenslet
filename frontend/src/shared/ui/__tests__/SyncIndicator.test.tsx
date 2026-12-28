import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import SyncIndicator from '../SyncIndicator'

const BASE_PROPS = {
  state: 'live' as const,
  syncStatus: { state: 'idle' as const },
  readOnly: false,
  hasDraft: false,
  connectionLabel: 'Connected',
  lastEditedLabel: 'just now',
  hasEdits: true,
  recentTouches: [{ path: '/sample.jpg', label: 'sample.jpg', timeLabel: '1m ago' }],
  isNarrow: false,
}

describe('SyncIndicator stable text slots', () => {
  it('keeps a failed write discoverable while another person is present and typing resumes', () => {
    const html = renderToStaticMarkup(
      <SyncIndicator
        {...BASE_PROPS}
        state="unstable"
        hasDraft
        syncStatus={{ state: 'error', message: 'Review this edit' }}
        viewerCount={2}
      />,
    )

    expect(html).toContain('aria-label="Sync status, Review this edit, Connected, 2 viewing with edit access"')
    expect(html).toContain('sync-state-unstable')
    expect(html).toContain('data-active="false"')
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
    const html = renderToStaticMarkup(
      <SyncIndicator {...BASE_PROPS} readOnly viewerCount={2} syncStatus={{ state: 'saving' }} />,
    )
    expect(html).toContain('aria-label="Sync status, Read-only, Connected"')
    expect(html).not.toContain('Saving')
    expect(html).not.toContain('viewing')
  })
})
