import { CompactLabel, compactLabelParts } from '../../shared/ui/CompactLabel'

type Siblings = readonly { name: string }[]

// The virtual tree only mounts a few rows. Compare against all siblings
// once per listing so the same label survives scrolling and count updates.
const partsByListing = new WeakMap<Siblings, ReturnType<typeof compactLabelParts>>()

function siblingParts(name: string, siblings?: Siblings) {
  if (!siblings || siblings.length < 2) return
  let parts = partsByListing.get(siblings)
  if (!parts) {
    parts = compactLabelParts(siblings.map(folder => folder.name))
    partsByListing.set(siblings, parts)
  }
  return parts.get(name)
}

export default function FolderName({ name, siblings }: { name: string; siblings?: Siblings }) {
  const parts = siblingParts(name, siblings)
  if (parts) {
    return (
      <span className="folder-name" title={name}>
        <CompactLabel text={name} parts={parts} />
      </span>
    )
  }
  // The gallery heading may have no sibling listing available.
  const number = name.match(/\p{Decimal_Number}{1,8}$/u)?.[0]
  return (
    <span className="folder-name" title={name}>
      <span>{number ? name.slice(0, -number.length) : name}</span>
      {number && <span>{number}</span>}
    </span>
  )
}
