import './compactLabel.css'

type Parts = { start: number; end: number }

function commonPrefix(a: string, b: string) {
  let i = 0
  while (i < a.length && a[i] === b[i]) i++
  return i
}

// Keep the distinguishing word or run number visible, even if every
// experiment shares a suffix such as "_validation_score".
function identifier(text: string, shared: number): Parts | undefined {
  if (shared < 5 || text.length < 10) return
  if (shared === text.length) shared--
  // Usually the word is more useful than a bare digit ("alpha01"). For
  // very long tokens prefer the changed run number, preserving its zeros.
  for (const token of text.matchAll(/[\p{L}\p{M}\p{Nd}]+/gu)) {
    const word = token[0]
    const start = token.index!
    const end = start + word.length
    if (end <= shared) continue
    if (word.length <= 10 && start > 0) {
      const separator = /^\p{Nd}/u.test(word) && /[_./-]/.test(text[start - 1])
      return { start: separator ? start - 1 : start, end }
    }
    // Cut an unbroken machine identifier only on plain ASCII boundaries.
    if (!/^[a-z0-9]+$/i.test(word)) return
    const from = Math.max(start, Math.min(shared - 2, end - 6))
    return { start: from, end: from + 6 }
  }
}

// Only neighbours in lexical order can have the longest common prefix.
// Compute once per collection, not for every pair of rendered rows.
export function compactLabelParts(labels: readonly string[]) {
  const ordered = [...new Set(labels)].sort()
  const result = new Map<string, Parts>()
  let previous = 0
  for (const [i, text] of ordered.entries()) {
    const next = commonPrefix(text, ordered[i + 1] ?? '')
    const parts = identifier(text, Math.max(previous, next))
    if (parts) result.set(text, parts)
    previous = next
  }
  return result
}

// A closed dropdown needs only its current option. Avoid sorting every
// field in a wide table just to display a single trigger.
export function selectedLabelParts(text: string, options: readonly { label: string }[]) {
  if (text.length < 10) return
  let shared = 0
  for (const { label } of options) {
    if (label !== text) shared = Math.max(shared, commonPrefix(text, label))
  }
  return identifier(text, shared)
}

export function CompactLabel({ text, parts }: { text: string; parts?: Parts }) {
  if (!parts) return <>{text}</>
  // Flex items are separate blocks in the accessibility tree and in
  // copied text. Keep one literal string and trim only its visual copy.
  return (
    <span className="compact-label" data-keep={parts.start <= text.length - parts.end ? 'start' : 'end'}>
      <span className="sr-only">{text}</span>
      <span aria-hidden="true" data-text={text.slice(0, parts.start)} />
      <span aria-hidden="true" data-text={text.slice(parts.start, parts.end)} className="compact-label-key" />
      {parts.end < text.length && <span aria-hidden="true" data-text={text.slice(parts.end)} />}
    </span>
  )
}
