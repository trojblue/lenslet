import { getImageLabel } from '../../lib/paths'
import type { RankingImage, RankingInstance } from './types'

export type LabeledImage = RankingImage & { label: string }
export type LabeledInstance = Omit<RankingInstance, 'images'> & { images: LabeledImage[] }

// Keep folder names out of downloads. The IDs still distinguish duplicates.
export function portableImageNames(instance: RankingInstance) {
  return Object.fromEntries(instance.images.map(({ image_id, source_path }) => (
    [image_id, getImageLabel(source_path)]
  )))
}

// Compare the same labels everywhere, including conflict review. Show parent
// folders only for duplicate filenames and only as far up as needed.
export function withImageLabels(instance: RankingInstance): LabeledInstance {
  const images = instance.images.map((image) => ({ ...image, label: getImageLabel(image.source_path) }))
  let pending = images
  for (let depth = 2; pending.length; depth += 1) {
    const counts = new Map<string, number>()
    for (const { label } of pending) counts.set(label, (counts.get(label) ?? 0) + 1)
    pending = pending.filter((image) => {
      if (counts.get(image.label) === 1) return false
      const parts = image.source_path.split(/[\\/]/).filter(Boolean)
      if (parts.length < depth) {
        image.label = image.source_path
        return false
      }
      image.label = parts.slice(-depth).join('/')
      return true
    })
  }
  return { ...instance, images }
}
