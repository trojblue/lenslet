import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import StatusBar, { statusBarContentKey } from '../StatusBar'

const noop = () => {}

function renderStatusBar(
  overrides: Partial<Parameters<typeof StatusBar>[0]> = {},
): string {
  return renderToStaticMarkup(
    <StatusBar
      indexing={null}
      updateCount={0}
      onRevealOffView={noop}
      onClearOffView={noop}
      browserZoomPercent={null}
      {...overrides}
    />,
  )
}

describe('StatusBar indexing banner lifecycle', () => {
  it('renders nothing when all banners are inactive', () => {
    expect(renderStatusBar()).toBe('')
  })

  it('leaves the partial selection announcement to the grid and prioritizes failed checks', () => {
    const partialSelection = { message: 'Selected 2 of 3 matches.', onDismiss: noop }
    const html = renderStatusBar({ partialSelection })
    expect(html).toContain(partialSelection.message)
    expect(html).toContain('aria-live="off"')
    expect(html).toContain('aria-label="Dismiss selection status"')

    const failed = renderStatusBar({ partialSelection, onRetrySelection: noop })
    expect(failed).toContain('Couldn’t check the selection')
    expect(failed).not.toContain(partialSelection.message)
  })

  it('offers one recovery for retained results and prevents duplicate retries', () => {
    const resultsFailure = { retrying: false, onRetry: noop }
    const failed = renderStatusBar({ resultsFailure })
    expect(failed).toContain('Couldn’t update results')
    expect(failed).toContain('>Retry</button>')
    expect(failed).not.toContain('disabled=')

    const pending = renderStatusBar({ resultsFailure: { ...resultsFailure, retrying: true } })
    expect(pending).toContain('aria-busy="true"')
    expect(pending).toContain('disabled=""')
    expect(pending).toContain('>Retry</button>')

    const selection = renderStatusBar({ resultsFailure, onRetrySelection: noop })
    expect(selection).toContain('Couldn’t check the selection')
    expect(selection).not.toContain('Couldn’t update results')
    expect(selection.match(/>Retry<\/button>/g)).toHaveLength(1)
  })

  it('shows indexing progress while startup indexing is running', () => {
    const html = renderStatusBar({
      indexing: {
        state: 'running',
        scope: '/shots',
        done: 12,
        total: 48,
      },
    })

    expect(html).toContain('Indexing in progress (/shots).')
    expect(html).toContain('12 of 48 indexed')
  })

  it('hides the indexing banner once indexing is ready', () => {
    const runningHtml = renderStatusBar({
      indexing: { state: 'running', done: 1, total: 2 },
    })
    const readyHtml = renderStatusBar({
      indexing: { state: 'ready', done: 2, total: 2 },
    })

    expect(runningHtml).toContain('Indexing in progress')
    expect(readyHtml).not.toContain('Indexing in progress')
  })

  it('shows a failure banner when indexing errors', () => {
    const html = renderStatusBar({
      indexing: {
        state: 'error',
        error: 'forced warm index failure',
      },
    })

    expect(html).toContain('Indexing failed.')
    expect(html).toContain('forced warm index failure')
  })

  it('renders a dismiss action for the browser zoom warning', () => {
    const html = renderStatusBar({
      browserZoomPercent: 110,
      onDismissBrowserZoomWarning: noop,
    })

    expect(html).toContain('Browser zoom 110%')
    expect(html).toContain('aria-label="Dismiss browser zoom warning"')
  })

  it('renders a dismiss action for table source warnings', () => {
    const html = renderStatusBar({
      tableSourceWarning: 'The selected source column produced no loadable gallery entries.',
      onDismissTableSourceWarning: noop,
    })

    expect(html).toContain('data-error="true"')
    expect(html).toContain('no loadable gallery entries')
    expect(html).toContain('aria-label="Dismiss image source warning"')
  })

  it('renders derived metric warnings', () => {
    const html = renderStatusBar({
      derivedMetricWarning: 'Derived score inputs unavailable in this view: q2.',
    })

    expect(html).toContain('Derived score inputs unavailable')
    expect(html).toContain('inputs unavailable')
    expect(html).toContain('q2')
  })

  it('distinguishes a new status kind while another warning remains', () => {
    const base = {
      indexing: null,
      updateCount: 0,
      onRevealOffView: noop,
      onClearOffView: noop,
      browserZoomPercent: 110,
    }

    expect(statusBarContentKey(base)).toBe('browser-zoom')
    expect(statusBarContentKey({
      ...base,
      indexing: { state: 'error' as const, error: 'failed' },
    })).toBe('indexing-error\u0000browser-zoom')
  })
})
