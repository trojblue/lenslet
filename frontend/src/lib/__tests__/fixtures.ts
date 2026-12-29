import type { ViewportBounds } from '../menuPosition'
import type { BrowseItemPayload, DerivedMetricSpec } from '../types'

export function makeItem(path: string, overrides: Partial<BrowseItemPayload> = {}): BrowseItemPayload {
  return {
    path,
    name: path.split('/').pop() ?? path,
    mime: 'image/jpeg',
    width: 100,
    height: 100,
    size: 1,
    has_thumbnail: true,
    has_metadata: true,
    ...overrides,
  }
}

export function makeDerivedMetricSpec(overrides: Partial<DerivedMetricSpec> = {}): DerivedMetricSpec {
  return {
    version: 1,
    id: 'rubric_1',
    name: 'Rubric score',
    intercept: 0,
    numericTerms: [{ key: 'q1', weight: 1, missing: 'invalid', zNormalize: false }],
    categoricalTerms: [],
    ...overrides,
  }
}

export function makeViewport(width: number, height: number, { left = 0, top = 0 } = {}): ViewportBounds {
  return { left, top, width, height, right: left + width, bottom: top + height }
}

export function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((fulfill, fail) => {
    resolve = fulfill
    reject = fail
  })
  return { promise, resolve, reject }
}

export class MemoryStorage implements Storage {
  private readonly values: Map<string, string>

  constructor(initial: Record<string, string> = {}) {
    this.values = new Map(Object.entries(initial))
  }

  get length(): number {
    return this.values.size
  }

  clear(): void {
    this.values.clear()
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null
  }

  key(index: number): string | null {
    return Array.from(this.values.keys())[index] ?? null
  }

  removeItem(key: string): void {
    this.values.delete(key)
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value)
  }
}
