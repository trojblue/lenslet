import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { compactLabelParts, selectedLabelParts } from '../CompactLabel'
import Dropdown, { getDropdownPanelClassName } from '../Dropdown'
import { filterDropdownOptions, flattenDropdownOptions } from '../dropdownSearch'
import SortControls, { sortOptions } from '../toolbar/SortControls'
import SortFields, { updateSortField } from '../toolbar/SortFields'

describe('Dropdown shared panel styling', () => {
  it('keeps Multiple fields in reach with a selected metric and adds Table order only for tables', () => {
    const metrics = ['score', 'source_row']
    for (const table of [false, true]) {
      const options = sortOptions(table, metrics)
      const values = (query: string) =>
        flattenDropdownOptions(filterDropdownOptions(options, query).options).map(option => option.value)
      expect(options.filter(group => group.pinned)).toEqual([options[0]])
      expect(options[0].options.map(option => option.value)).toEqual(
        table ? ['builtin:row', 'multiple'] : ['multiple'],
      )
      expect(values('').filter(value => value === 'multiple')).toHaveLength(1)
      expect(values('').filter(value => value === 'builtin:row')).toHaveLength(table ? 1 : 0)
      for (const query of ['reset', 'Clear sort', 'original', 'unsorted']) {
        expect(values(query)).toEqual(table ? ['builtin:row'] : [])
      }
      for (const query of ['multiple', 'then by', 'ties']) {
        expect(values(query)).toEqual(['multiple'])
      }
      expect(values('source')).toEqual(['metric:source_row'])
      expect(values('score')).toEqual(['metric:score'])
    }
  })

  it('preserves the same distinguishing part in the closed trigger and sibling labels', () => {
    const labels = [
      'test_loss', 'eval_000014_validation', 'eval_000015_validation', 'eval_000015_validation',
      'run_short_α1', 'run_short_α2', 'large_set_0000098', 'large_set_000009',
    ]
    const options = labels.map(label => ({ label }))
    const parts = compactLabelParts(labels)
    for (const [i, text] of labels.entries()) {
      const part = parts.get(text)
      expect(selectedLabelParts(text, options)).toEqual(part)
      expect(part && text.slice(part.start, part.end)).toBe(
        [undefined, '_000014', '_000015', '_000015', 'α1', 'α2', '_0000098', '_000009'][i],
      )
    }
  })

  it('offers multiple fields with at least one numeric metric alongside Star rating', () => {
    const choices = (keys: string[]) => flattenDropdownOptions(sortOptions(true, keys))
    expect(sortOptions(false).some(group => group.pinned)).toBe(false)
    expect(sortOptions(true)[0].options.map(option => option.value)).toEqual(['builtin:row'])
    expect(choices([]).map(option => option.value)).not.toContain('multiple')
    expect(choices(['rating', 'Star rating', 'Multiple fields…']).map(option => option.label)).toEqual([
      'Table order', 'Multiple fields…', 'Date added', 'Filename', 'Star rating', 'Random',
      'rating', 'Metric Star rating', 'Metric Multiple fields…',
    ])
  })

  it('names the entire visible sort and keeps the primary field while a new order loads', () => {
    const html = renderToStaticMarkup(
      <SortControls sortSpec={{
        kind: 'metric', key: 'quality', dir: 'desc',
        thenBy: [{ kind: 'builtin', key: 'rating', dir: 'desc' }, { kind: 'metric', key: 'noise', dir: 'asc' }],
      }} pendingSort={{ kind: 'builtin', key: 'row', dir: 'asc' }} />,
    )
    expect(html).toContain('aria-label="Sort by quality descending, then Star rating descending, then noise ascending"')
    expect(html).toContain('title="Reverse quality only"')
    expect(html.replace(/<[^>]+>/g, '')).toBe('quality+2')
    expect(html).toContain('data-sort-direction="desc"')
  })

  it('offers Table order only after removing the final field from a compound table sort', () => {
    const editor = (tableOrderOnClear: boolean) => renderToStaticMarkup(
      <SortFields terms={[]} tableOrderOnClear={tableOrderOnClear} onEdit={() => {}} onFinish={() => {}} />,
    )
    const cleared = editor(true)
    expect(cleared).toContain('aria-label="Sort field 1 First field…"')
    expect(cleared).toContain('>Use table order</button>')
    expect(cleared).not.toMatch(/disabled=""|Later fields break exact ties|aria-describedby/)
    expect(editor(false)).toMatch(/<button[^>]*disabled=""[^>]*>Apply sort/)
  })

  it('keeps an unavailable field visible without applying a shorter order', () => {
    const html = renderToStaticMarkup(
      <SortFields tableOrderOnClear metricKeys={['quality']} terms={[
        { kind: 'metric', key: 'quality', dir: 'desc' },
        { kind: 'metric', key: 'noise', dir: 'asc' },
      ]} onEdit={() => {}} onFinish={() => {}} />,
    )
    expect(html).toContain('aria-label="Sort field 2 noise"')
    expect(html).toContain('Field 2 is unavailable.')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Apply sort/)
  })

  it('swaps populated fields with their own directions and never duplicates one in a new row', () => {
    const stars = { kind: 'builtin', key: 'rating', dir: 'asc' } as const
    const metric = { kind: 'metric', key: 'rating', dir: 'desc' } as const
    const noise = { kind: 'metric', key: 'noise', dir: 'asc' } as const
    const terms = [stars, metric, noise]
    expect(updateSortField(terms, 0, { ...metric, dir: 'asc' })).toEqual([metric, stars, noise])
    expect(updateSortField(terms, 3, metric)).toEqual([stars, metric, noise])
  })

  it('keeps a single literal metric name when the displayed label needs to shrink', () => {
    const key = 'evaluation_model_12_loss'
    const html = renderToStaticMarkup(
      <SortControls sortSpec={{ kind: 'metric', key, dir: 'desc' }}
        metricKeys={['evaluation_model_11_loss', key]} />,
    )
    expect(html).toContain(`aria-label="Sort by ${key}"`)
    expect(html.replace(/<[^>]+>/g, '')).toBe(key)
    expect(html).toContain('data-text="_12"')
  })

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
