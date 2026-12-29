import type { PendingSidecarEdit } from '../../api/items'
import { editsForReview } from '../../features/inspector/hooks/sidecarDraftGuards'

// Describe the same decision that the Inspector will show. Opening a group
// from an empty gallery selection is the only case that creates new picks.
export function annotationReview(
  path: string,
  blocked: readonly [string, PendingSidecarEdit][],
  selected: readonly string[],
  loaded: ReadonlyMap<string, number> | null,
) {
  const recovered = blocked.every(([, edit]) => edit.recovered)
  const count = blocked.length.toLocaleString()
  const first = blocked[0]
  let size = 1
  let picks: string[] | undefined
  if (blocked.length > 1 && first[0] === path) {
    if (selected.length > 1 && selected.includes(path)) {
      const selection = new Set(selected)
      size = editsForReview(blocked.filter(([key]) => selection.has(key))).length
    } else if (!selected.length && loaded?.has(path) && first[1].recovered) {
      const matches = editsForReview(blocked.filter(([key]) => loaded.has(key)))
      if (matches.length > 1) {
        picks = matches.map(([key]) => key)
        size = picks.length
      }
    }
  }

  const single = blocked.length <= 1
  const label = single ? 'Review' : size === blocked.length ? 'Review all'
    : size === 1 ? 'Review one' : `Review ${size.toLocaleString()}`
  const message = single ? `${recovered ? 'Recovered' : 'Unsaved'} edits for ${path}`
    : `${count} ${recovered ? 'recovered' : 'unsaved'} edits`
  const detail = single ? path : size === blocked.length ? `${count} images` : `of ${count} images`
  return { recovered, picks, message, label, detail }
}
