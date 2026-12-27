import { useLayoutEffect, useMemo, useState } from 'react'
import type { BrowseItemPayload } from '../../lib/types'
import { browseEntityStore } from '../model/browseEntityStore'

export function useBrowseEntityVersion(
  paths: readonly string[],
  seed?: ReadonlyMap<string, BrowseItemPayload>,
): number {
  const [version, setVersion] = useState(0)
  const pathKey = useMemo(() => paths.join('\u0000'), [paths])
  const revision = browseEntityStore.revision()
  useLayoutEffect(() => {
    const update = () => setVersion(current => current + 1)
    const unsubscribe = browseEntityStore.subscribe(paths, update)
    // Register before seeding so a large retained window stays pinned.
    if (seed) browseEntityStore.seed(seed.values())
    // Recheck the read only if the store changed between render and
    // subscription. Subscribing to the same snapshot needs no extra commit.
    if (revision !== browseEntityStore.revision()) update()
    return unsubscribe
  }, [pathKey]) // eslint-disable-line react-hooks/exhaustive-deps
  return version
}

// The query owns membership together with its counts and positions.
// Projected rows can lack the fields needed to evaluate the filter.
export function useBrowseEntities(paths: readonly string[]): BrowseItemPayload[] {
  const version = useBrowseEntityVersion(paths)
  return useMemo(() => {
    const items: BrowseItemPayload[] = []
    for (const path of paths) {
      const item = browseEntityStore.get(path)
      if (item) items.push(item)
    }
    return items
  }, [paths, version])
}
