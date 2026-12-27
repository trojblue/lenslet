import { describe, expect, it } from 'vitest'
import { measureBrowserZoom } from '../useBrowserZoomWarning'

function viewport(displayScale: number, zoom = 1) {
  return {
    screen: { width: 1920 },
    outerWidth: 1382,
    outerHeight: 855,
    innerWidth: Math.round(1366 / zoom),
    innerHeight: Math.round(768 / zoom),
    devicePixelRatio: displayScale * zoom,
  }
}

describe('browser zoom measurement', () => {
  it.each([1, 1.25, 1.5, 2, 2.625])('keeps a calibrated %sx display through page zoom', scale => {
    let reading = measureBrowserZoom(viewport(scale))
    expect(reading.percent).toBe(100)
    for (const zoom of [80, 100, 110, 125, 150, 175, 200, 100]) {
      reading = measureBrowserZoom(viewport(scale, zoom / 100), reading)
      expect(reading.percent).toBe(zoom)
    }
  })

  it('recognizes a pre-zoomed tab when its dimensions corroborate a single display scale', () => {
    expect(measureBrowserZoom(viewport(1.25, 1.1)).percent).toBe(110)
    expect(measureBrowserZoom(viewport(1.5, 1.75)).percent).toBe(175)
    expect(measureBrowserZoom(viewport(1.25, 0.8)).percent).toBe(80)
  })

  it('does not mistake docked tools for zoom on a high-DPI display', () => {
    const full = viewport(1.25)
    const docked = { ...full, innerWidth: 1093 }
    expect(measureBrowserZoom(docked).percent).toBeNull()
    const ready = measureBrowserZoom(full)
    expect(measureBrowserZoom(docked, ready).percent).toBe(100)
    const zoomed = measureBrowserZoom(viewport(1.25, 1.1), ready)
    expect(measureBrowserZoom({ ...viewport(1.25, 1.1), innerWidth: 790 }, zoomed).percent).toBe(110)
  })

  it('recalibrates for a display change and honors a separate pinch scale', () => {
    const initial = measureBrowserZoom(viewport(1))
    const highDPI = measureBrowserZoom(viewport(2), initial)
    expect(highDPI.percent).toBe(100)
    const pinched = measureBrowserZoom({ ...viewport(2), visualViewport: { scale: 1.5 } }, highDPI)
    expect(pinched.percent).toBe(150)
    expect(measureBrowserZoom(viewport(2), pinched).percent).toBe(100)
  })

  it('tracks a fractional resolution change on the same layout and resets on return', () => {
    const normal = viewport(1)
    const scaled = measureBrowserZoom(viewport(1.1), measureBrowserZoom(normal))
    expect(scaled.percent).toBe(110)
    expect(measureBrowserZoom(normal, scaled).percent).toBe(100)
  })
})
