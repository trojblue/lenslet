import { useRef } from 'react'
import { usePrepaintEffect } from '../model/facetPresentation'

// A browser can reset scrollTop when a tab or its surrounding drawer
// becomes hidden. Read it before the ancestor changes, even if the last
// scroll event hasn't fired, and restore it before the first visible frame.
export function useMetricPanelScroll<T extends HTMLElement = HTMLDivElement>(
  active: boolean,
  scope: string | undefined,
) {
  const panel = useRef<T>(null)
  const saved = useRef<{ scope?: string; top: number | 'end' }>()
  usePrepaintEffect(() => {
    const node = panel.current
    if (!active || !node) return
    const last = saved.current
    if (last && last.scope === scope) {
      node.scrollTop = last.top === 'end' ? node.scrollHeight : last.top
    }
    return () => {
      const top = Math.max(0, node.scrollTop)
      const bottom = top > 0 && top + node.clientHeight >= node.scrollHeight - 1
      saved.current = { scope, top: bottom ? 'end' : top }
    }
  }, [active, scope])
  return panel
}
