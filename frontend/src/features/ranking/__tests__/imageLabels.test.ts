import { expect, it } from 'vitest'
import { withImageLabels } from '../imageLabels'

it('distinguishes duplicate photo names with just enough of the path in each set', () => {
  const paths = [
    '/photos/north/lakes/view.jpg',
    '/photos/south/lakes/view.jpg',
    'east\\beaches\\view.jpg',
    'view.jpg',
    '/photos/south/lakes/summit.jpg',
  ]
  const raw = paths.map((source_path, index) => ({ source_path, image_id: String(index), url: '' }))
  const instance = { instance_id: 'set', instance_index: 0, max_ranks: paths.length, images: raw }
  const { images } = withImageLabels(instance)
  expect(images.map((image) => image.label)).toEqual([
    'north/lakes/view.jpg',
    'south/lakes/view.jpg',
    'beaches/view.jpg',
    'view.jpg',
    'summit.jpg',
  ])
  expect(images.map((image) => image.source_path)).toEqual(paths)
})
