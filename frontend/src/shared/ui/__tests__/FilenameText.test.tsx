import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { filenameParts, FilenameText } from '../FilenameText'

describe('filename truncation', () => {
  const name = 'u16_fpn_experiment_retrieval_v04_candidate_set_bs8_step_1008_ema_fjord.jpg'

  it('keeps the final number at the start of the suffix on a small card', () => {
    expect(filenameParts(name).ending).toBe('1008_ema_fjord')
    expect(filenameParts(name, true).ending).toBe('step_1008_ema_fjord')
  })

  it('keeps the folder and the sequence number when basenames repeat', () => {
    const path = 'Run 2/sample_2.png'
    expect(filenameParts(path)).toEqual({ start: 'Run 2/sample', ending: '_2', extension: '.png' })
    expect(filenameParts(path, true).ending).toBe('sample_2')
    expect(filenameParts('Run 3/prediction_1.jpg', true).ending).toBe('1')
    expect(filenameParts('Run 10/frame-０３.png').ending).toBe('-０３')
    expect(filenameParts('Run 10/output.png').start).toBe('Run 10/output')
    const inline = renderToStaticMarkup(<FilenameText name={path} keepQualifier />)
    expect(inline).toContain('>Run 2/sample</span>')
    expect(inline).toContain('>_2</span>.png')
  })

  it('keeps the last word intact across scripts and combining marks', () => {
    expect(filenameParts('long_experiment_实验结果.png').ending).toBe('实验结果')
    expect(filenameParts('long_experiment_cafe\u0301.png').ending).toBe('cafe\u0301')
  })

  it('keeps the sample identifier ahead of a long generated suffix in the grid and Inspector', () => {
    const folder = 'Very long set name for crops/'
    const suffix = '_' + 'render'.repeat(17)
    const path = folder + 'sample_12000' + suffix + '.jpg'
    expect(filenameParts(path, true)).toEqual({
      start: folder, ending: 'sample_12000' + suffix, extension: '.jpg',
    })
    const html = renderToStaticMarkup(<FilenameText name={path} thumbnail highlight="sample_12000_re" />)
    const plain = html.replace(/<\/?mark[^>]*>/g, '')
    expect(plain).toContain('<span>/sample_</span>')
    expect(plain).toContain('<span class="filename-ending">12000</span>')
    expect(plain.replace(/<[^>]+>/g, '')).toBe(path)
    const marked = Array.from(html.matchAll(/<mark[^>]*>([^<]*)<\/mark>/g), match => match[1])
    expect(marked.join('')).toBe('sample_12000_re')
  })

  it.each([
    ['2020 Winter morning near the valley.jpg', 'valley'],
    ['2022- Sunset on a tropical beach.jpg', 'beach'],
    ['0004_Sunrise_over_the_Pacific_Ocean.jpg', 'Ocean'],
    ['Camera/0004_Sunrise_over_the_Pacific_Ocean.jpg', ''],
  ])('leaves a leading number in the title of %s', (filename, ending) => {
    expect(filenameParts(filename).ending).toBe(ending)
  })

  it.each([
    ['Run 2/prediction_102.jpg', '2/', '102'],
    ['baseline 10/img_36.png', '10/', '36'],
    ['Run 10\\frame-０３.png', '10\\', '０３'],
    [name, '', '1008'],
  ])('protects just the distinguishing numbers in a small thumbnail of %s', (path, run, number) => {
    const basename = path.split(/[/\\]/).pop()
    const html = renderToStaticMarkup(<FilenameText name={path} thumbnail highlight={basename} />)
    const parts = html.replace(/<\/?mark[^>]*>/g, '')
    if (run) expect(parts).toContain('<span class="thumb-run">' + run + '</span>')
    expect(parts).toContain('<span class="filename-ending">' + number + '</span>')
    expect(parts.replace(/<[^>]+>/g, '')).toBe(path)
    const marked = Array.from(html.matchAll(/<mark[^>]*>([^<]*)<\/mark>/g), (match) => match[1])
    expect(marked.join('')).toBe(basename)
  })

  it.each([name, 'Run 1/图像  １２.png', '/a/family 👨‍👩‍👧‍👦.webp', 'plain', 'sample_015', 'abcdef.jpg'])(
    'preserves every character of %s without an inserted ellipsis',
    (filename) => {
      const html = renderToStaticMarkup(<FilenameText name={filename} />)
      expect(html.replace(/<[^>]+>/g, '')).toBe(filename)
    },
  )

  it.each(['A/', 'İstanbul/', 'Prediction_1.JPG\\'])('highlights only the basename after %s', (folder) => {
    const filename = folder + 'Prediction_1.JPG'
    const html = renderToStaticMarkup(<FilenameText name={filename} highlight="prediction_1.jpg" />)
    const marked = Array.from(html.matchAll(/<mark[^>]*>([^<]*)<\/mark>/g), (match) => match[1])
    expect(marked.join('')).toBe('Prediction_1.JPG')
    expect(html.replace(/<[^>]+>/g, '')).toBe(filename)
  })
})
