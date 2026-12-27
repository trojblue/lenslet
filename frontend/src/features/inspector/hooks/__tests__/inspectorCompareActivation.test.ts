import { describe, expect, it } from 'vitest'
import { resolveCompareMetadataTargets } from '../metadataRequestGuards'
import { resolveMetadataComparison } from '../useInspectorUiState'

describe('inspector metadata comparison', () => {
  const automatic = { available: true, autoload: true, requested: false, expanded: true }
  const manual = { ...automatic, autoload: false }

  it('requires a selection with two usable targets even for an explicit request', () => {
    for (const targets of [
      resolveCompareMetadataTargets(false, ['/a.png', '/b.png']),
      resolveCompareMetadataTargets(true, ['/a.png', '']),
    ]) {
      const available = targets.paths.length >= 2
      expect(resolveMetadataComparison({ ...automatic, available })).toEqual({ ready: false, open: false })
      expect(resolveMetadataComparison({ ...manual, available, requested: true })).toEqual({ ready: false, open: false })
    }
  })

  it('hydrates automatic metadata even when the saved disclosure is closed', () => {
    expect(resolveMetadataComparison(automatic)).toEqual({ ready: true, open: true })
    expect(resolveMetadataComparison({ ...automatic, expanded: false })).toEqual({ ready: true, open: false })
  })

  it('waits for a manual request even when the saved disclosure is open, then retains loaded data', () => {
    expect(resolveMetadataComparison(manual)).toEqual({ ready: false, open: false })
    const requested = { ...manual, requested: true }
    expect(resolveMetadataComparison(requested)).toEqual({ ready: true, open: true })
    expect(resolveMetadataComparison({ ...requested, expanded: false })).toEqual({ ready: true, open: false })
  })
})
