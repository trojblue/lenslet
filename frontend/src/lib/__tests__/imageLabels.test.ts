import { describe, expect, it } from 'vitest'
import { imageLabels } from '../imageLabels'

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
    expect(paths.map(imageLabels(paths).label)).toEqual([
      'Run 1/prediction_1.jpg', 'Run 10/Rejected #2/prediction_1.jpg',
      'Run 10/Picks/组 3/prediction_1.jpg', 'reference.jpg', '组 3/other.jpg', '组 4/other.jpg',
    ])
  })

  it('treats percent escapes, spaces and Unicode as literal data', () => {
    const paths = ['/A%2FB/ test  100%.png', '/A/B/ test  100%.png', 'run\\X\\sample.jpg', 'run/Y/sample.jpg']
    expect(paths.map(imageLabels(paths).label)).toEqual([
      'A%2FB/ test  100%.png', 'A/B/ test  100%.png', 'X/sample.jpg', 'Y/sample.jpg',
    ])
  })

  it('identifies peer updates from a different folder even with the same filename', () => {
    const label = imageLabels(['/Run 1/prediction.jpg'], '/Run 1').label
    expect(label('/Run 1/prediction.jpg')).toBe('prediction.jpg')
    expect(label('/Run 1/filtered.jpg')).toBe('filtered.jpg')
    expect(label('/Run 10/prediction.jpg')).toBe('/Run 10/prediction.jpg')
    expect(label('/prediction.jpg')).toBe('/prediction.jpg')
  })

  it('uses the basename for a single result or a filtered photo in All images', () => {
    const a = '/trip/a.jpg'
    const b = '/trip/export/a.jpg'
    const together = imageLabels([a, b]).label
    expect([together(a), together(b)]).toEqual(['a.jpg', 'export/a.jpg'])
    const filtered = imageLabels([a]).label
    expect(filtered(a)).toBe('a.jpg')
    expect(filtered(b)).toBe('a.jpg')
    expect(together(b)).toBe('export/a.jpg')
  })

  it('qualifies duplicate names across both edges without changing older presentations', () => {
    const a = '/runs/July/a.jpg'
    const b = '/runs/Aug/a.jpg'
    const c = '/archive/a.jpg'
    const first = imageLabels([a])
    const more = imageLabels([a, b], '/', first)
    const earlier = imageLabels([c, a, b], '/', more)

    expect(first.label(a)).toBe('a.jpg')
    expect(more.label(a)).toBe('July/a.jpg')
    expect(more.label(c)).toBe('a.jpg')
    expect(earlier.paths.map(earlier.label)).toEqual(['archive/a.jpg', 'runs/July/a.jpg', 'runs/Aug/a.jpg'])
    expect(imageLabels([c, a, b], '/', earlier)).toBe(earlier)
  })

  it('drops displaced duplicates on an interior refresh and resets the peer scope on a gallery change', () => {
    const a = '/A/x.jpg'
    const b = '/B/x.jpg'
    const c = '/A/y.jpg'
    const first = imageLabels([a, b, c])
    const updated = imageLabels([a, '/A/z.jpg', c, '/A/extra.jpg'], '/', first)
    expect(first.label(a)).toBe('A/x.jpg')
    expect(updated.label(a)).toBe('x.jpg')
    expect(updated.label(b)).toBe('x.jpg')
    expect(imageLabels(updated.paths, '/A', updated).label(b)).toBe(b)
  })
})
