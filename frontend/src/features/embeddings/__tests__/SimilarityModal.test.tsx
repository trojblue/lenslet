import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { EmbeddingSpec } from '../../../lib/types'
import SimilarityModal from '../SimilarityModal'

const EMBEDDINGS: EmbeddingSpec[] = [{
  name: 'clip',
  dimension: 768,
  metric: 'cosine',
  dtype: 'float32',
}]

function renderModal(selectedPath: string | null, previousPath?: string): string {
  return renderToStaticMarkup(
    <SimilarityModal
      embeddings={EMBEDDINGS}
      selectedPath={selectedPath}
      initialSearch={previousPath ? { path: previousPath, embedding: 'clip', limit: 50, minimum: null } : undefined}
      onClose={() => {}}
      onSearch={async () => true}
    />,
  )
}

describe('SimilarityModal prepared presentation', () => {
  it('mounts a selected path in the stable path-mode shell', () => {
    const html = renderModal('/sample.jpg')

    expect(html).toContain('similarity-modal-shell')
    expect(html).toContain('similarity-modal-body scrollbar-thin')
    expect(html).toContain('similarity-modal-query')
    expect(html).toContain('similarity-modal-status')
    expect(html).toContain('value="/sample.jpg"')
    expect(html).toMatch(/aria-pressed="true"[^>]*>Selected image/)
    expect(html).toMatch(/<div class="[^"]*invisible[^"]*"><label for="similarity-vector">/)
  })

  it('keeps the full previous query editable when adjusting a search from another selected image', () => {
    const seed = '/Run 10/التجربة_long_experiment_retrieval_v04_candidate_set_bs8_step_963_ema_foothills.jpg'
    const html = renderModal('/other.jpg', seed)
    const input = html.match(/<input[^>]*id="similarity-path"[^>]*>/)?.[0]
    expect(input).toContain(`value="${seed}"`)
    expect(input).not.toContain('dir="rtl"')
    expect(html).toMatch(/<button[^>]*data-initial-focus[^>]*type="submit"/)
    expect(html).toContain('aria-label="Use selected image"')
  })

  it('mounts vector mode directly when no path is selected', () => {
    const html = renderModal(null)

    expect(html).toContain('Vector (base64 float32)')
    expect(html).toMatch(/aria-pressed="true"[^>]*>Vector input/)
    expect(html).toMatch(/<div class="[^"]*invisible[^"]*"><label for="similarity-path">/)
    expect(html).not.toContain('placeholder="Select an image first"')
  })
})
