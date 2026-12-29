import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { metricCaptionName } from '../GalleryCell'

describe('Metric captions when the toolbar hides the sort field', () => {
  it.each([
    ['metric_089', 'metric_088', '_089'],
    ['experiment_blue_score', 'experiment_red_score', 'blue'],
    ['معيار_٠٨٩', 'معيار_٠٨٨', '٠٨٩'],
  ])('keeps the distinguishing part of %s alongside its full text', (label, sibling, key) => {
    const html = renderToStaticMarkup(metricCaptionName(label, [{ label }, { label: sibling }]))
    expect(html).toContain(`data-text="${key}" class="compact-label-key"`)
    expect(html.replace(/<[^>]+>/g, '')).toBe(label)
  })

  it('skips the extra label elements when the toolbar shows the field', () => {
    expect(renderToStaticMarkup(metricCaptionName('metric_089'))).not.toContain('compact-label')
  })
})
