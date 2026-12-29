import { useLayoutEffect, useMemo, useState } from 'react'
import type { BrowseItemPayload } from '../../lib/types'
import { browseEntityStore } from '../model/browseEntityStore'

export function useBrowseEntityVersion(
  paths: readonly string[],
  seed?: readonly BrowseItemPayload[] | ReadonlyMap<string, BrowseItemPayload>,
): number {
  const [version, setVersion] = useState(0)
  const [view] = useState(() => browseEntityStore.observe(() => setVersion(current => current + 1)))
  const revision = browseEntityStore.revision()
  useLayoutEffect(() => view.release, [view])
  useLayoutEffect(() => {
    const added = view.replace(paths)
    // Register before seeding so a large retained window stays pinned.
    if (seed && added.some(path => !browseEntityStore.get(path))) browseEntityStore.seed(seed.values())
    // A change between render and registration must be visible before paint.
    if (revision !== browseEntityStore.revision()) setVersion(current => current + 1)
  }, [paths, seed, view]) // eslint-disable-line react-hooks/exhaustive-deps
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
