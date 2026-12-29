import { expect, it } from 'vitest'
import { previewSizeFor } from '../previewSize'

it('uses the fitted physical edge with room for detail, including on portrait displays', () => {
  const photo = { width: 5600, height: 4480 }
  const phone = { width: 390, height: 800 }
  expect(previewSizeFor(photo, phone, 2)).toBe('compact')
  expect(previewSizeFor(photo, phone, 3)).toBe('standard')
  expect(previewSizeFor({ width: 2000, height: 4000 }, phone, 2)).toBe('standard')
  expect(previewSizeFor(photo, { width: 1280, height: 690 }, 1)).toBe('compact')
  expect(previewSizeFor(photo, { width: 1280, height: 720 }, 1)).toBe('standard')
})

it('keeps one standard version for small sources and unmeasured images', () => {
  const size = { width: 640, height: 480 }
  expect(previewSizeFor({ width: 2048, height: 420 }, size, 1)).toBe('standard')
  expect(previewSizeFor(undefined, size, 1)).toBe('standard')
  expect(previewSizeFor({ width: 0, height: 4000 }, size, 1)).toBe('standard')
})
