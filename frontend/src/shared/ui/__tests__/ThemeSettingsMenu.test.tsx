import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { TableLaunchStatusPayload } from '../../../lib/types'
import ThemeSettingsMenu, {
  getThemeMenuPanelMaxHeight,
  getThemeMenuPanelPosition,
  ImageColumnSetting,
  resolveSourceColumnMenuState,
  resolveThemeMenuSelection,
} from '../ThemeSettingsMenu'

import SettingsSource, { formatSourceRefresh } from '../SettingsSource'
import { copyToClipboard } from '../toolbar/clipboard'

describe('ThemeSettingsMenu selection model', () => {
  it('normalizes unknown selection to default', () => {
    expect(resolveThemeMenuSelection('teal')).toBe('teal')
    expect(resolveThemeMenuSelection('not-a-theme')).toBe('default')
  })

  it('resolves source column selector state from table source options', () => {
    const state = resolveSourceColumnMenuState({
      enabled: true,
      current: 'image_url',
      columns: [
        {
          name: 'image_url',
          selected: true,
          sample_total: 100,
          sample_loadable: 0,
          sample_usable: 0,
        },
        {
          name: 'candidate',
          selected: false,
          sample_total: 100,
          sample_loadable: 100,
          sample_usable: 100,
        },
      ],
      warning: 'The selected source column produced no loadable gallery entries.',
    })

    expect(state.enabled).toBe(true)
    expect(state.selectedSourceColumn).toBe('image_url')
    expect(state.selectedSourceStatus?.sample_usable).toBe(0)
  })

  const base: TableLaunchStatusPayload = {
    can_switch_source: true,
    source_column: 'original',
    path_mode: 'explicit',
    root_policy: 'none',
    source_table_rows: 1,
    gallery_rows: 1,
    skipped_rows: { total: 0 },
    media_source_kind: 'http',
    dimension_coverage: { known: 0, missing: 1, total: 1 },
    dimension_cache_policy: 'none',
    dimension_write_policy: 'none',
    original_media_policy: {
      mode: 'backend_proxy_required',
      source_kind: 'http',
      proxy_available: true,
    },
    warnings: [],
  }

  it('keeps the read-only column visible while its table statistics refresh', () => {
    const status = { ...base, can_switch_source: false, warnings: ['Only applies to original'] }
    const owner = renderToStaticMarkup(<SettingsSource status={base} />)
    const reader = renderToStaticMarkup(<SettingsSource status={status} />)
    const pending = renderToStaticMarkup(<SettingsSource status={status} activeColumn="alternate" />)
    expect(owner).not.toContain('Image column')
    expect(reader).toContain('<dt>Image column</dt><dd>original</dd>')
    expect(pending).toContain('<dt>Image column</dt><dd>alternate</dd>')
    expect(pending).toContain('Table rows')
    expect(pending).toContain('aria-busy="true"')
    expect(pending).not.toContain('0 of 1')
    expect(pending).not.toContain('Only applies to original')
    expect(pending).not.toContain('Via Lenslet')
  })

  it('formats current and restart-required table source state', () => {
    expect(formatSourceRefresh({
      ...base,
      source_refresh: { state: 'current', generation: 'generation-a' },
    })).toBe('Up to date')
    expect(formatSourceRefresh({
      ...base,
      source_refresh: {
        state: 'restart-required',
        generation: 'generation-a',
        message: 'The source table changed; restart Lenslet to load the new snapshot.',
      },
    })).toBe('The source table changed; restart Lenslet to load the new snapshot.')
  })
})

describe('Image column feedback', () => {
  const columns = ['original', 'preview'].map((name) => ({
    name, selected: name === 'original', sample_total: 1, sample_loadable: 1, sample_usable: 1,
  }))

  it.each([1, 2])('describes the shared impact only for a switchable picker (%s options)', (count) => {
    const html = renderToStaticMarkup(
      <ImageColumnSetting columns={columns.slice(0, count)} value="original"
        switching={false} error={null} onChange={vi.fn()} />,
    )
    const trigger = html.match(/<button[^>]*aria-label="Image column original"[^>]*>/)?.[0]
    const id = html.match(/id="([^"]+)">Resets everyone’s view<\/span>/)?.[1]
    expect(Boolean(id)).toBe(count > 1)
    if (id) expect(trigger).toContain(`aria-describedby="${id}"`)
    else expect(trigger).not.toContain('aria-describedby')
  })

  it.each([true, false])('keeps the known source when options are unavailable (pending=%s)', (pending) => {
    const html = renderToStaticMarkup(
      <ImageColumnSetting
        columns={[]}
        value=""
        load={{ value: 'original', pending, retry: vi.fn() }}
        switching={false}
        error={null}
        onChange={vi.fn()}
      />,
    )
    const trigger = html.match(/<button[^>]*aria-label="Image column original"[^>]*>/)?.[0]
    expect(trigger).toContain('disabled')
    expect(trigger?.includes('aria-busy="true"')).toBe(pending)
    expect(html).toContain(pending ? 'Loading image columns' : 'Couldn’t load image columns')
    expect(html.includes('Retry')).toBe(!pending)
  })

  it.each([
    { state: 'pending', switching: true, error: null },
    { state: 'failed', switching: false, error: 'Permission denied.' },
    { state: 'settled', switching: false, error: null },
  ])('retains the selected column and associates the current status when $state', ({ switching, error }) => {
    const html = renderToStaticMarkup(
      <ImageColumnSetting
        columns={columns}
        value="original"
        onChange={() => {}}
        switching={switching}
        error={error}
      />,
    )
    const trigger = html.match(/<button[^>]*aria-label="Image column original"[^>]*>/)?.[0]
    const id = html.match(/id="([^"]+)" role="status"/)?.[1]
    expect(html).toContain('>original</span>')
    expect(trigger?.includes('disabled')).toBe(switching)
    expect(trigger?.includes('aria-busy="true"')).toBe(switching)
    expect(trigger?.includes(`aria-describedby="${id}"`)).toBe(Boolean(switching || error))
    expect(html.includes('Switching…')).toBe(switching)
    expect(html.includes('Change failed')).toBe(Boolean(error))
    if (error) expect(html).toContain(error)
  })
})

describe('ThemeSettingsMenu panel positioning', () => {
  it('aligns the mobile panel with a trigger away from the viewport edge', () => {
    const pos = getThemeMenuPanelPosition({
      placement: 'mobile',
      anchorRect: { left: 22, right: 120, top: 790, bottom: 830 },
      viewport: { left: 0, top: 0, width: 390, height: 844, right: 390, bottom: 844 },
    })

    expect(pos.left).toBe(22)
    expect(pos.bottomEdge).toBe(782)
  })

  it('positions sidebar panel to the right with vertical clamp', () => {
    const pos = getThemeMenuPanelPosition({
      placement: 'sidebar',
      anchorRect: { left: 12, right: 50, top: 730, bottom: 760 },
      viewport: { left: 0, top: 0, width: 510, height: 800, right: 510, bottom: 800 },
    })

    expect(pos.left).toBe(60)
    expect(pos.bottomEdge).toBe(760)
  })

  it('keeps the panel inside an offset visual viewport', () => {
    const pos = getThemeMenuPanelPosition({
      placement: 'sidebar',
      anchorRect: { left: 8, right: 42, top: 318, bottom: 348 },
      viewport: { left: 32, top: 96, width: 300, height: 260, right: 332, bottom: 356 },
    })

    expect(pos.left).toBe(40)
    expect(pos.bottomEdge).toBe(348)
  })

  it('keeps the entire panel inside the viewport and above its trigger', () => {
    const pos = getThemeMenuPanelPosition({
      placement: 'mobile',
      anchorRect: { left: 380, right: 420, top: 790, bottom: 830 },
      viewport: { left: 0, top: 0, width: 390, height: 844, right: 390, bottom: 844 },
    })

    expect(pos).toEqual({ left: 72, bottomEdge: 782, width: 310, maxHeight: 774 })
  })

  it('uses the viewport in landscape when a toolbar drawer occupies the bottom half', () => {
    expect(getThemeMenuPanelMaxHeight(
      'mobile',
      { left: 324, right: 480, top: 151, bottom: 195 },
      { left: 0, top: 0, width: 740, height: 360, right: 740, bottom: 360 },
    )).toBe(344)
  })

  it('caps async growth at the trigger-anchored bottom edge', () => {
    const viewport = { left: 0, top: 0, width: 1440, height: 920, right: 1440, bottom: 920 }

    expect(getThemeMenuPanelMaxHeight(
      'sidebar',
      { left: 8, right: 48, top: 868, bottom: 908 },
      viewport,
    )).toBe(900)
    expect(getThemeMenuPanelMaxHeight(
      'mobile',
      { left: 12, right: 120, top: 820, bottom: 864 },
      viewport,
    )).toBe(804)
  })
})

describe('ThemeSettingsMenu mounts', () => {
  const noop = () => {}

  it('renders sidebar trigger variant', () => {
    const html = renderToStaticMarkup(
      <ThemeSettingsMenu value="default" onChange={noop} placement="sidebar" />,
    )

    expect(html).toContain('theme-settings-menu-trigger-sidebar')
    expect(html).toContain('aria-label="Settings"')
    expect(html).toContain('title="Settings"')
  })

  it('renders mobile trigger variant', () => {
    const html = renderToStaticMarkup(
      <ThemeSettingsMenu value="charcoal" onChange={noop} placement="mobile" />,
    )

    expect(html).toContain('theme-settings-menu-trigger-mobile')
    expect(html).toContain('aria-label="Settings"')
    expect(html).toContain('>Settings</span>')
  })
})

describe('SettingsSource', () => {
  it('renders remote HF launch provenance with copy command', () => {
    const html = renderToStaticMarkup(
      <SettingsSource
        launchSession={{
          kind: 'hf_dataset',
          loaded_from_label: 'Hugging Face dataset',
          target_label: 'incantor/aes-composite-x0.2-additional-images',
          title_label: 'incantor/aes-composite-x0.2-additional-images',
          detail_label: 'Read-only session',
          copy_command: 'lenslet incantor/aes-composite-x0.2-additional-images',
        }}
      />,
    )

    expect(html).toContain('Source details')
    expect(html).toContain('Hugging Face dataset')
    expect(html).toContain('incantor/aes-composite-x0.2-additional-images')
    expect(html).toContain('Read-only session')
    expect(html).toContain('Copy command')
  })

  it('omits copy command when backend marks the session unsafe to copy', () => {
    const html = renderToStaticMarkup(
      <SettingsSource
        launchSession={{
          kind: 'local_parquet',
          loaded_from_label: 'Local Parquet',
          target_label: '.../items.parquet',
          title_label: 'items.parquet',
          detail_label: 'Changes saved alongside the table',
          copy_command: null,
        }}
      />,
    )

    expect(html).toContain('Local Parquet')
    expect(html).toContain('.../items.parquet')
    expect(html).not.toContain('Copy command')
  })

  it('allows manual copying when the clipboard property itself is blocked', async () => {
    vi.stubGlobal('navigator', {
      get clipboard() { throw new Error('Clipboard access blocked') },
    })
    try {
      await expect(copyToClipboard('lenslet owner/repo')).resolves.toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('returns false instead of throwing when clipboard copy fails', async () => {
    const clipboard = {
      writeText: vi.fn(async () => {
        throw new Error('denied')
      }),
    }

    await expect(copyToClipboard('lenslet owner/repo', clipboard)).resolves.toBe(false)
    expect(clipboard.writeText).toHaveBeenCalledWith('lenslet owner/repo')
  })
})
