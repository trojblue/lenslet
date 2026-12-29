import { describe, expect, it } from 'vitest'
import {
  filterDropdownOptions,
  findNextEnabledOption,
  findOptionByPrefix,
  flattenDropdownOptions,
  getDropdownHighlight,
} from '../dropdownSearch'

describe('dropdownSearch', () => {
  it('cycles by initial and refines a typed label without selecting a disabled entry', () => {
    const choices = [
      { value: 'c0', label: 'Confidence 0', disabled: true },
      { value: 'c1', label: 'Color' },
      { value: 'c2', label: 'Confidence' },
    ]
    expect(findOptionByPrefix(choices, null, 'c')?.value).toBe('c1')
    expect(findOptionByPrefix(choices, 'c1', 'co')?.value).toBe('c1')
    expect(findOptionByPrefix(choices, 'c1', 'con')?.value).toBe('c2')
    expect(findOptionByPrefix(choices, 'c2', 'c')?.value).toBe('c1')
    expect(findOptionByPrefix(choices, 'c2', 'z')).toBeUndefined()
  })

  it('matches labels, values, and keywords with all query tokens', () => {
    const result = filterDropdownOptions([
      { value: 'metric:l0p_style_family', label: 'Style family', keywords: ['l0p_style_family'] },
      { value: 'metric:quality_score', label: 'Quality score', keywords: ['quality_score'] },
    ], 'l0p family')

    expect(flattenDropdownOptions(result.options).map((option) => option.value)).toEqual([
      'metric:l0p_style_family',
    ])
    expect(result.matchCount).toBe(1)
    expect(result.totalCount).toBe(2)
  })

  it('keeps only groups with matching options', () => {
    const result = filterDropdownOptions([
      {
        label: 'Layout',
        options: [
          { value: 'layout:grid', label: 'Grid' },
          { value: 'layout:adaptive', label: 'Justified rows' },
        ],
      },
      {
        label: 'Sort by',
        options: [
          { value: 'builtin:added', label: 'Date added' },
          { value: 'metric:quality_score', label: 'Quality score' },
        ],
      },
    ], 'quality')

    expect(result.options).toEqual([
      {
        label: 'Sort by',
        options: [
          { value: 'metric:quality_score', label: 'Quality score' },
        ],
      },
    ])
  })

  it('moves through enabled options only', () => {
    const options = [
      { value: 'a', label: 'A' },
      { value: 'b', label: 'B', disabled: true },
      { value: 'c', label: 'C' },
    ]

    expect(findNextEnabledOption(options, 'a', 1)?.value).toBe('c')
    expect(findNextEnabledOption(options, 'c', 1)?.value).toBe('a')
    expect(findNextEnabledOption(options, 'a', -1)?.value).toBe('c')
  })

  it('keeps an empty-value choice active and skips filtered or disabled choices', () => {
    const options = [
      { value: 'disabled', label: 'Unavailable', disabled: true },
      { value: '', label: 'Choose metric' },
      { value: 'quality', label: 'Quality' },
    ]

    expect(getDropdownHighlight(options, null, '', false)).toBe('')
    expect(getDropdownHighlight(options, '', 'quality', false)).toBe('')
    expect(getDropdownHighlight(options, 'disabled', 'quality', false)).toBe('quality')
    const matches = filterDropdownOptions(options, 'qual')
    expect(getDropdownHighlight(flattenDropdownOptions(matches.options), '', null, false)).toBe('quality')
    expect(getDropdownHighlight(options.slice(0, 1), '', null, false)).toBeNull()
  })

  it('does not replace freeform input before the user navigates to a suggestion', () => {
    const options = [{ value: 'known', label: 'Known' }]
    expect(getDropdownHighlight(options, null, 'known', true)).toBeNull()
    expect(getDropdownHighlight(options, 'known', 'k', true)).toBe('known')
    expect(getDropdownHighlight([], 'known', 'custom', true)).toBeNull()
  })
})
