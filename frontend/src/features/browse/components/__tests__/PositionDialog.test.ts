import { describe, expect, it } from 'vitest'
import { parsePosition } from '../PositionDialog'

describe('Gallery positions', () => {
  it.each(['en-US', 'fr-FR', 'de-CH', 'hi-IN', 'ar-EG'])('accepts displayed numbers in %s', locale => {
    for (const value of [1, 1585, 250000]) {
      expect(parsePosition(value.toLocaleString(locale), 250000, locale)).toBe(value)
      expect(parsePosition(value.toLocaleString(locale, { useGrouping: false }), 250000, locale)).toBe(value)
      expect(parsePosition(String(value), 250000, locale)).toBe(value)
    }
  })

  it.each(['', '0', '-1', '10001', '1,2', '1.1', '1e3', '3 photos', '1 000', '1,000.0'])(
    'rejects invalid or out of range %j', input => expect(parsePosition(input, 10000, 'en-US')).toBeNull(),
  )
})
