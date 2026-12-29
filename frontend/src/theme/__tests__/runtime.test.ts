import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import Brand from '../../shared/ui/Brand'
import { applyThemePreset, buildThemedFaviconHref } from '../runtime'
import { createThemeDocument } from './fixtures'

describe('theme runtime apply contracts', () => {
  it('applies preset tokens and remains idempotent on repeated apply', () => {
    const fake = createThemeDocument()

    applyThemePreset('teal', fake.doc)
    applyThemePreset('teal', fake.doc)

    expect(fake.root.getAttribute('data-lenslet-theme')).toBe('teal')
    expect(fake.root.style.getPropertyValue('--accent')).toBe('#2dd4bf')
    expect(fake.links).toHaveLength(1)
    expect(fake.links[0].getAttribute('sizes')).toBe('any')
  })

  it('updates favicon href when accent changes between presets', () => {
    const fake = createThemeDocument()
    const fallback = fake.doc.createElement('link')
    fallback.setAttribute('rel', 'icon')
    fallback.setAttribute('type', 'image/x-icon')
    fallback.setAttribute('href', '/favicon.ico')
    fake.doc.head.appendChild(fallback)

    applyThemePreset('teal', fake.doc)
    const firstHref = fake.links[0]?.getAttribute('href')
    applyThemePreset('charcoal', fake.doc)
    const secondHref = fake.links[0]?.getAttribute('href')

    expect(fake.links).toHaveLength(1)
    expect(fallback.getAttribute('type')).toBe('image/svg+xml')
    expect(fallback.getAttribute('sizes')).toBe('any')
    expect(firstHref).not.toEqual(secondHref)
    expect(secondHref).toContain(encodeURIComponent('#86b7ff'))
  })

  it('keeps the toolbar and tab marks identical in shape with no outlines', () => {
    const brand = renderToStaticMarkup(createElement(Brand))
    const href = buildThemedFaviconHref('#2dd4bf')
    expect(href).toBe(buildThemedFaviconHref('#2dd4bf'))
    const svg = decodeURIComponent(href.split(',')[1])
    const paths = (markup: string) => markup.match(/ d="[^"]+"/g)
    expect(paths(svg)).toHaveLength(2)
    expect(paths(svg)).toEqual(paths(brand))
    expect(svg + brand).not.toContain('stroke')
  })
})
