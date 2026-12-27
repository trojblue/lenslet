import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import FitImageButton from '../FitImageButton'

describe('FitImageButton', () => {
  it('names the action and relative zoom, with native sizes in the accessible hint', () => {
    const detail = 'A at 76% and B at 68% of original size.'
    const html = renderToStaticMarkup(
      <FitImageButton readout="Fit" detail={detail} label="Reset comparison" onFit={() => {}} />,
    )
    expect(html).toContain('aria-label="Reset comparison"')
    expect(html).toContain('>Fit</span>')
    expect(html).toContain(`title="Reset comparison. ${detail}`)
    const description = html.match(/aria-describedby="([^"]+)"/)?.[1]
    expect(html).toContain(`role="tooltip" id="${description}"`)
    expect(html.split('role="tooltip"')[1]).toContain(detail)
  })

  it('keeps single-image percentages and omits measurements until an image is available', () => {
    const single = renderToStaticMarkup(<FitImageButton percent={68} onFit={() => {}} />)
    expect(single).toContain('>68%</span>')
    const pending = renderToStaticMarkup(<FitImageButton readout={null} onFit={() => {}} />)
    expect(pending).toContain('aria-disabled="true"')
    expect(pending).toContain('>—</span>')
    expect(pending).not.toMatch(/aria-describedby|title=|%/)
  })
})
