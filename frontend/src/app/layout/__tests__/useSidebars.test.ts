import { describe, expect, it } from 'vitest'
import {
  DEFAULT_LEFT_SIDEBAR_WIDTH,
  SIDEBAR_STORAGE_KEYS,
  getSidebarResizeRange,
  persistSidebarWidth,
  readPersistedSidebarWidths,
} from '../useSidebars'

class MemoryStorage implements Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  private readonly data = new Map<string, string>()

  constructor(initial?: Record<string, string>) {
    if (!initial) return
    for (const [key, value] of Object.entries(initial)) {
      this.data.set(key, value)
    }
  }

  getItem(key: string): string | null {
    return this.data.get(key) ?? null
  }

  setItem(key: string, value: string): void {
    this.data.set(key, value)
  }

  removeItem(key: string): void {
    this.data.delete(key)
  }
}

describe('useSidebars resize and persistence helpers', () => {
  it('uses a compact fresh-install left sidebar width', () => {
    expect(DEFAULT_LEFT_SIDEBAR_WIDTH).toBe(260)
  })

  it('loads the shared and right widths while pruning obsolete left keys', () => {
    const storage = new MemoryStorage({
      [SIDEBAR_STORAGE_KEYS.left]: '341',
      [SIDEBAR_STORAGE_KEYS.right]: '299',
      'leftW.folders': '286',
      'leftW.metrics': '320',
      'leftW.derived': '520',
      leftW: '250',
    })

    expect(readPersistedSidebarWidths(storage)).toEqual({
      leftW: 341,
      rightW: 299,
    })
    expect(storage.getItem('leftW.folders')).toBeNull()
    expect(storage.getItem('leftW.metrics')).toBeNull()
    expect(storage.getItem('leftW.derived')).toBeNull()
    expect(storage.getItem('leftW')).toBeNull()
  })

  it('ignores invalid persisted values', () => {
    const storage = new MemoryStorage({
      [SIDEBAR_STORAGE_KEYS.left]: '-5',
      [SIDEBAR_STORAGE_KEYS.right]: 'not-a-number',
    })

    expect(readPersistedSidebarWidths(storage)).toEqual({
      leftW: null,
      rightW: null,
    })
  })

  it('persists shared and right widths independently', () => {
    const storage = new MemoryStorage()
    persistSidebarWidth(storage, SIDEBAR_STORAGE_KEYS.left, 332)
    persistSidebarWidth(storage, SIDEBAR_STORAGE_KEYS.right, 304)

    expect(storage.getItem(SIDEBAR_STORAGE_KEYS.left)).toBe('332')
    expect(storage.getItem(SIDEBAR_STORAGE_KEYS.right)).toBe('304')

    persistSidebarWidth(storage, SIDEBAR_STORAGE_KEYS.left, 360)
    expect(storage.getItem(SIDEBAR_STORAGE_KEYS.left)).toBe('360')
    expect(storage.getItem(SIDEBAR_STORAGE_KEYS.right)).toBe('304')
  })

  const dock = {
    viewportWidth: 1000,
    userLeftOpen: true,
    userRightOpen: true,
    leftPreferredWidth: 260,
    rightPreferredWidth: 300,
  }

  it('constrains the left handle to the available space beside the inspector', () => {
    const input = { ...dock, activeSide: 'left' as const }
    expect(getSidebarResizeRange({ ...input, leftPreferredWidth: 20 })).toMatchObject({
      minWidth: 260, maxWidth: 280, width: 260,
    })
    expect(getSidebarResizeRange({ ...input, leftPreferredWidth: 880 })?.width).toBe(280)
  })

  it('constrains the right handle without shrinking the center or closing the left panel', () => {
    const input = { ...dock, activeSide: 'right' as const }
    expect(getSidebarResizeRange({ ...input, rightPreferredWidth: 50 })).toMatchObject({
      minWidth: 280, maxWidth: 320, width: 280,
    })
    expect(getSidebarResizeRange({ ...input, rightPreferredWidth: 950 })?.width).toBe(320)
  })

  it('uses the displayed width as the drag origin when a wider preference is constrained', () => {
    const input = { ...dock, activeSide: 'right' as const, rightPreferredWidth: 900 }
    expect(getSidebarResizeRange({ ...input, viewportWidth: 1440 })?.width).toBe(660)
    expect(getSidebarResizeRange({ ...input, viewportWidth: 760, userLeftOpen: false })?.width).toBe(320)
  })

  it('omits handles for closed panels and ones with no room to resize', () => {
    const input = { ...dock, activeSide: 'left' as const }
    expect(getSidebarResizeRange({ ...input, userLeftOpen: false })).toBeNull()
    expect(getSidebarResizeRange({ ...input, viewportWidth: 320, userRightOpen: false })).toBeNull()
    expect(getSidebarResizeRange({ ...input, viewportWidth: 930 })).toBeNull()
  })
})
