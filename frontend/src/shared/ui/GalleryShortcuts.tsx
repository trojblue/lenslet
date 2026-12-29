import { platformModifier } from '../../lib/keyboard'

export default function GalleryShortcuts({ canWrite }: { canWrite: boolean }) {
  const mod = platformModifier()
  return (
    <dl className="gallery-shortcuts">
      <div><dt>Search and browse</dt><dd><kbd>/</kbd> then <kbd>Enter</kbd></dd></div>
      <div><dt>Move focus only</dt><dd><kbd>{mod}</kbd> arrows</dd></div>
      <div><dt>Toggle selection</dt><dd><kbd>Space</kbd> or <kbd>{mod}</kbd> click</dd></div>
      <div><dt>Select a range</dt><dd><kbd>Shift</kbd> click or arrows</dd></div>
      <div><dt>Move between images</dt><dd><kbd>Arrows</kbd></dd></div>
      <div><dt>Jump one screen</dt><dd><kbd>PgUp</kbd><kbd>PgDn</kbd></dd></div>
      <div><dt>Go to position</dt><dd><kbd>G</kbd></dd></div>
      <div><dt>First or last in row</dt><dd><kbd>Home</kbd><kbd>End</kbd></dd></div>
      {canWrite && (
        <div><dt>Set or clear rating</dt><dd><kbd>1</kbd>–<kbd>5</kbd> or <kbd>0</kbd></dd></div>
      )}
      <div><dt>Open image or return</dt><dd><kbd>Enter</kbd> or <kbd>Esc</kbd></dd></div>
      <div><dt>Compare selection</dt><dd><kbd>C</kbd></dd></div>
      <div><dt>Preview one side</dt><dd>Hold <kbd>1</kbd> or <kbd>2</kbd></dd></div>
      <div><dt>Fit or actual size</dt><dd><kbd>Z</kbd></dd></div>
      <div><dt>Zoom in or out</dt><dd><kbd>+</kbd><kbd>−</kbd></dd></div>
      <div><dt>Pan image</dt><dd><kbd>Shift</kbd> arrows</dd></div>
    </dl>
  )
}
