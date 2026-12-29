import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import Brand from '../../shared/ui/Brand'
import { applyThemePreset, buildThemedFaviconHref } from '../runtime'

type FakeLink = {
  attrs: Map<string, string>
  setAttribute: (name: string, value: string) => void
  getAttribute: (name: string) => string | null
}

function createFakeLink(): HTMLLinkElement {
  const attrs = new Map<string, string>()
  const link: FakeLink = {
    attrs,
    setAttribute: (name: string, value: string) => {
      attrs.set(name, value)
    },
    getAttribute: (name: string) => attrs.get(name) ?? null,
  }
  return link as unknown as HTMLLinkElement
}

function createFakeDocument(): {
  doc: Document
  links: HTMLLinkElement[]
  getRootAttribute: (name: string) => string | null
  getRootToken: (token: string) => string
} {
  const links: HTMLLinkElement[] = []
  const rootAttrs = new Map<string, string>()
  const styleValues = new Map<string, string>()
  let dynamicLink: HTMLLinkElement | null = null

  const doc = {
    documentElement: {
      style: {
        setProperty: (name: string, value: string) => {
          styleValues.set(name, value)
        },
        getPropertyValue: (name: string) => styleValues.get(name) ?? '',
      },
      setAttribute: (name: string, value: string) => {
        rootAttrs.set(name, value)
      },
    },
    head: {
      querySelector: (selector: string) => {
        if (selector !== 'link[rel="icon"]') return null
        return dynamicLink
      },
      appendChild: (node: unknown) => {
        const link = node as HTMLLinkElement
        dynamicLink = link
        links.push(link)
        return node
      },
    },
    createElement: (_tag: string) => createFakeLink(),
  } as unknown as Document

  return {
    doc,
    links,
    getRootAttribute: (name: string) => rootAttrs.get(name) ?? null,
    getRootToken: (token: string) => styleValues.get(token) ?? '',
  }
}

describe('theme runtime apply contracts', () => {
  it('applies preset tokens and remains idempotent on repeated apply', () => {
    const fake = createFakeDocument()

    applyThemePreset('teal', fake.doc)
    applyThemePreset('teal', fake.doc)

    expect(fake.getRootAttribute('data-lenslet-theme')).toBe('teal')
    expect(fake.getRootToken('--accent')).toBe('#2dd4bf')
    expect(fake.links).toHaveLength(1)
    expect(fake.links[0].getAttribute('sizes')).toBe('any')
  })

  it('updates favicon href when accent changes between presets', () => {
    const fake = createFakeDocument()
    const fallback = createFakeLink()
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
