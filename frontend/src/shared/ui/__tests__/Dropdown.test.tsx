import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import Dropdown, { getDropdownPanelClassName } from '../Dropdown'
import SortControls from '../toolbar/SortControls'

describe('Dropdown shared panel styling', () => {
  it('keeps the shared sort readable with and without the field list', () => {
    for (const metricKeys of [[], ['mean_absolute_error']]) {
      const html = renderToStaticMarkup(
        <SortControls sortSpec={{ kind: 'metric', key: 'mean_absolute_error', dir: 'desc' }} metricKeys={metricKeys} />,
      )
      expect(html).toContain('aria-label="Sort by mean_absolute_error"')
      expect(html).toContain('>mean_absolute_error</span>')
    }
  })

  it('includes the Lenslet scrollbar class for searchable and menu panels', () => {
    expect(getDropdownPanelClassName('metric-panel', true).split(/\s+/)).toEqual(
      expect.arrayContaining([
        'dropdown-panel',
        'scrollbar-thin',
        'dropdown-panel-searchable',
        'metric-panel',
      ]),
    )
    expect(getDropdownPanelClassName('menu-panel').split(/\s+/)).toEqual(
      expect.arrayContaining(['dropdown-panel', 'scrollbar-thin', 'menu-panel']),
    )
  })

  it('names the field and the visible choice together', () => {
    const html = renderToStaticMarkup(
      <Dropdown
        value="source_alt"
        onChange={() => {}}
        options={[{ value: 'source_alt', label: 'Originals' }]}
        aria-label="Image column"
      />,
    )
    expect(html).toContain('aria-label="Image column Originals"')
  })

  it('renders one editable app-owned combobox for freeform values', () => {
    const html = renderToStaticMarkup(
      <Dropdown
        value="custom"
        onChange={() => {}}
        options={[{ value: 'known', label: 'Known' }]}
        editable
        aria-label="Categorical value"
      />,
    )

    expect(html).toContain('role="combobox"')
    expect(html).toContain('value="custom"')
    expect(html).not.toContain('<select')
  })

  it.each([true, false])('connects field errors to the trigger when editable is %s', (editable) => {
    const html = renderToStaticMarkup(
      <Dropdown
        value=""
        onChange={() => {}}
        options={[]}
        editable={editable}
        aria-label="Metric"
        aria-invalid
        aria-describedby="metric-error"
      />,
    )
    const trigger = html.match(editable ? /<input\b[^>]+>/ : /<button\b[^>]+>/)?.[0]
    expect(trigger).toContain('aria-invalid="true"')
    expect(trigger).toContain('aria-describedby="metric-error"')
  })
})
