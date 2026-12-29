import { vi } from 'vitest'
import { MemoryStorage } from '../../lib/__tests__/fixtures'

export function installThemeWindow() {
  vi.stubGlobal('window', {
    localStorage: new MemoryStorage(),
    location: { origin: 'http://127.0.0.1:7070', pathname: '/' },
  })
}

function createElement() {
  const attributes = new Map<string, string>()
  return {
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    getAttribute: (name: string) => attributes.get(name) ?? null,
  }
}

export function createThemeDocument() {
  const links: HTMLLinkElement[] = []
  const tokens = new Map<string, string>()
  const doc = {
    documentElement: {
      ...createElement(),
      style: {
        setProperty: (key: string, value: string) => tokens.set(key, value),
        getPropertyValue: (key: string) => tokens.get(key) ?? '',
      },
    },
    head: {
      querySelector: (selector: string) => selector === 'link[rel="icon"]'
        ? links.find(link => link.getAttribute('rel') === 'icon') ?? null
        : null,
      appendChild(link: HTMLLinkElement) {
        links.push(link)
        return link
      },
    },
    createElement,
  } as unknown as Document
  return { doc, links, root: doc.documentElement }
}
