import { expect, it } from 'vitest'
import { deriveIndicatorState } from '../presenceUi'

it.each([
  ['offline', true, 'offline'],
  ['live', true, 'unstable'],
  ['connecting', true, 'unstable'],
  ['reconnecting', false, 'unstable'],
  ['connecting', false, 'connecting'],
  ['idle', false, 'connecting'],
  ['live', false, 'live'],
] as const)('shows %s with degraded=%s as %s', (connection, degraded, expected) => {
  expect(deriveIndicatorState(connection, degraded)).toBe(expected)
})
