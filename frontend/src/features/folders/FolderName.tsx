// Keep numbered siblings distinguishable even in a deeply indented tree.
// The browser truncates only the prefix, and the full text stays in the DOM.
export default function FolderName({ name }: { name: string }) {
  const number = name.match(/\p{Decimal_Number}{1,4}$/u)?.[0]
  return (
    <span className="folder-name" title={name}>
      <span>{number ? name.slice(0, -number.length) : name}</span>
      {number && <span>{number}</span>}
    </span>
  )
}
