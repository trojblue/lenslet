import { afterEach, expect, it, vi } from 'vitest'
import config from './vite.config'

afterEach(() => vi.unstubAllEnvs())

function devRoutes() {
  const { server } = config({ command: 'serve', mode: 'development' })
  const [[pattern, target]] = Object.entries(server?.proxy ?? {})
  expect(pattern.startsWith('^')).toBe(true) // Other keys are literal URL prefixes in Vite.
  return { route: new RegExp(pattern), target }
}

it('proxies Lenslet endpoints, including nested routes and query strings, without taking over assets', () => {
  vi.stubEnv('LENSLET_DEV_BACKEND_PORT', undefined)
  const { route, target } = devRoutes()
  expect(target).toBe('http://127.0.0.1:7070')
  for (const path of [
    '/health', '/sync/state', '/events?lenslet_workspace=test', '/presence/join',
    '/table/source-columns', '/table/source-column', '/folders/query', '/folders/paths',
    '/item/detail', '/metadata?path=a.jpg', '/embeddings', '/embeddings/search', '/refresh',
    '/thumb?path=a.jpg', '/preview?path=a.jpg', '/file?path=a.jpg', '/og-image', '/search', '/views',
    '/export-comparison', '/rank/dataset',
  ]) expect(path).toMatch(route)
  for (const path of [
    '/src/main.tsx', '/@vite/client', '/file-picker.svg', '/views.css', '/ranking.js',
    '/move', '/delete', '/export-intent',
  ]) expect(path).not.toMatch(route)
})

it('accepts only a port override for the local backend', () => {
  vi.stubEnv('LENSLET_DEV_BACKEND_PORT', '7071')
  expect(devRoutes().target).toBe('http://127.0.0.1:7071')
  for (const invalid of ['0', '65536', '7071/path']) {
    vi.stubEnv('LENSLET_DEV_BACKEND_PORT', invalid)
    expect(devRoutes).toThrow('LENSLET_DEV_BACKEND_PORT')
  }
})
