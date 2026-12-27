import { describe, expect, it } from 'vitest'
import { createImageLabeler } from '../imageLabels'

describe('gallery filename labels', () => {
  it('retains the first different folder per group, even for deeper results', () => {
    const paths = [
      '/experiments/Run 1/prediction_1.jpg',
      '/experiments/Run 10/Rejected #2/prediction_1.jpg',
      '/experiments/Run 10/Picks/组 3/prediction_1.jpg',
      '/experiments/Run 10/Picks/组 3/reference.jpg',
      '/experiments/Run 10/Picks/组 3/other.jpg',
      '/experiments/Run 10/Picks/组 4/other.jpg',
    ]
    expect(paths.map(createImageLabeler(paths))).toEqual([
      'Run 1/prediction_1.jpg', 'Run 10/Rejected #2/prediction_1.jpg',
      'Run 10/Picks/组 3/prediction_1.jpg', 'reference.jpg', '组 3/other.jpg', '组 4/other.jpg',
    ])
  })

  it('treats percent escapes, spaces and Unicode as literal data', () => {
    const paths = ['/A%2FB/ test  100%.png', '/A/B/ test  100%.png', 'run\\X\\sample.jpg', 'run/Y/sample.jpg']
    expect(paths.map(createImageLabeler(paths))).toEqual([
      'A%2FB/ test  100%.png', 'A/B/ test  100%.png', 'X/sample.jpg', 'Y/sample.jpg',
    ])
  })

  it('identifies peer updates from a different folder even with the same filename', () => {
    const label = createImageLabeler(['/Run 1/prediction.jpg'], '/Run 1')
    expect(label('/Run 1/prediction.jpg')).toBe('prediction.jpg')
    expect(label('/Run 1/filtered.jpg')).toBe('filtered.jpg')
    expect(label('/Run 10/prediction.jpg')).toBe('/Run 10/prediction.jpg')
    expect(label('/prediction.jpg')).toBe('/prediction.jpg')
  })

  it('uses the basename for a single result or a filtered photo in All images', () => {
    const a = '/trip/a.jpg'
    const b = '/trip/export/a.jpg'
    const together = createImageLabeler([a, b])
    expect([together(a), together(b)]).toEqual(['a.jpg', 'export/a.jpg'])
    const filtered = createImageLabeler([a])
    expect(filtered(a)).toBe('a.jpg')
    expect(filtered(b)).toBe('a.jpg')
    expect(together(b)).toBe('export/a.jpg')
  })
})
