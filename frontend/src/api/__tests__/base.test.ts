import { afterEach, describe, expect, it, vi } from 'vitest'
import { apiUrl } from '../base'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('api base URL helpers', () => {
  it('computes urls from current runtime location on each call', () => {
    vi.stubEnv('VITE_API_BASE', 'http://localhost:7070')

    vi.stubGlobal('window', { location: new URL('http://localhost:5173') })
    expect(apiUrl('/health')).toBe('http://localhost:7070/health')

    vi.stubGlobal('window', { location: new URL('https://shared.example.com') })
    expect(apiUrl('/health')).toBe('/health')
  })

  it('normalizes paths without a leading slash', () => {
    vi.stubEnv('VITE_API_BASE', '')

    expect(apiUrl('folders')).toBe('/folders')
  })
})
