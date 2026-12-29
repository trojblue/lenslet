// Keep the last sequence number with its suffix. A fixed number of characters
// can split a step number or leave only a shared ending like "_ema_fjord.jpg".
export function filenameParts(name: string, keepQualifier = false) {
  const extension = name.match(/\.[a-z0-9]{1,8}$/i)?.[0] ?? ''
  const stem = name.slice(0, name.length - extension.length)
  const short = stem.match(/[_-]?(\p{Nd}{1,12}[^\p{Nd}/\\]{0,18})$/u)
  // Keep an embedded ID ahead of a long machine suffix. A leading year
  // or a number followed by prose should leave the title intact.
  const numbered = short ?? stem.match(/[^\p{Nd}/\\](\p{Nd}{1,12}[_.-][^\p{Nd}\s/\\]+)$/u)
  const folder = /[/\\]/.test(stem)
  const qualify = keepQualifier || (folder && !short && !!numbered)
  let ending = !qualify && folder
    ? numbered?.[0] ?? ''
    : numbered?.[1] ?? stem.match(/(?:\p{L}\p{M}*){1,10}$/u)?.[0] ?? ''
  if (qualify && numbered) {
    const qualifier = stem.slice(0, -ending.length).match(/(?:^|[^a-z])([a-z]{1,6}[_-])$/i)?.[1]
    if (qualifier) ending = qualifier + ending
  }
  const start = stem.slice(0, stem.length - ending.length)
  return { start, ending, extension }
}

type FilenameTextProps = {
  name: string
  highlight?: string
  keepQualifier?: boolean
  thumbnail?: boolean
}

// Match against the original filename once, even if the match spans a split.
export function FilenameText({ name, highlight, keepQualifier, thumbnail }: FilenameTextProps) {
  const basenameAt = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1
  // On one line, prioritize the distinguishing folder and the final number
  // (“Run 2/…” and “_2.png”). The Inspector can use its second line for more.
  const { start, ending, extension } = filenameParts(name, !basenameAt && keepQualifier)
  const query = highlight?.trim()
  const index = query ? name.slice(basenameAt).toLowerCase().indexOf(query.toLowerCase()) : -1
  const match = index < 0 ? -1 : basenameAt + index
  function part(text: string, offset: number) {
    if (!query || match < 0) return text
    const from = Math.max(0, match - offset)
    const to = Math.min(text.length, match - offset + query.length)
    if (from >= to) return text
    return (
      <>
        {text.slice(0, from)}
        <mark className="bg-accent/20 text-inherit">{text.slice(from, to)}</mark>
        {text.slice(to)}
      </>
    )
  }
  // In a dense grid, the run and image numbers can be the only difference
  // between two photos. Let the extension yield before either identifier.
  const sequence = thumbnail && ending.match(/\p{Nd}+/u)
  if (sequence) {
    const numberAt = start.length + (sequence.index ?? 0)
    const numberEnd = numberAt + sequence[0].length
    const run = basenameAt ? name.slice(0, basenameAt).match(/\p{Nd}+[/\\]/u) : null
    const runAt = run?.index ?? 0
    const runEnd = runAt + (run?.[0].length ?? 0)
    const prefixLength = numberAt - basenameAt
    const splitFolder = !run && prefixLength > 0 && basenameAt > prefixLength
    return (
      <span className="filename-text thumb-sequence">
        <span className="thumb-sequence-stem">
          {runAt > 0 && <span className="filename-start">{name.slice(0, runAt)}</span>}
          {run && <span className="thumb-run">{run[0]}</span>}
          {splitFolder ? (
            <span className="thumb-prefix">
              <span className="filename-start">{name.slice(0, basenameAt - 1)}</span>
              <span>{part(name.slice(basenameAt - 1, numberAt), basenameAt - 1)}</span>
            </span>
          ) : (
            <span className="filename-start" data-short={run && numberEnd - runAt <= 9 || undefined}>
              {part(name.slice(runEnd, numberAt), runEnd)}
            </span>
          )}
          <span className="filename-ending">{part(sequence[0], numberAt)}</span>
        </span>
        {numberEnd < name.length && <span>{part(name.slice(numberEnd), numberEnd)}</span>}
      </span>
    )
  }
  if (start.length < 4 || (!ending && !extension)) return <>{part(name, 0)}</>
  return (
    <span className="filename-text" data-keep-folder={(basenameAt > 0 && !!ending) || undefined}>
      <span className="filename-start">{part(start, 0)}</span>
      <span className="filename-tail">
        {ending && <span className="filename-ending">{part(ending, start.length)}</span>}
        {part(extension, start.length + ending.length)}
      </span>
    </span>
  )
}
