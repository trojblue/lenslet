export function EmptyInspector({ canWrite }: { canWrite: boolean }): JSX.Element {
  return (
    <div className="inspector-empty">
      <h2>Inspector</h2>
      <p>Select an image to see details.</p>
      <details className="inspector-shortcuts">
        <summary>Keyboard shortcuts</summary>
        <dl>
          <div><dt>Move between images</dt><dd><kbd>Arrow keys</kbd></dd></div>
          <div><dt>Jump one screen</dt><dd><kbd>PgUp</kbd><kbd>PgDn</kbd></dd></div>
          <div><dt>First or last in row</dt><dd><kbd>Home</kbd><kbd>End</kbd></dd></div>
          <div><dt>Open image</dt><dd><kbd>Enter</kbd></dd></div>
          <div><dt>Toggle selection</dt><dd><kbd>Space</kbd></dd></div>
          <div><dt>Select a range</dt><dd><kbd>Shift</kbd> click or arrows</dd></div>
          {canWrite && <>
            <div><dt>Rate image</dt><dd><kbd>1</kbd>–<kbd>5</kbd></dd></div>
            <div><dt>Clear rating</dt><dd><kbd>0</kbd></dd></div>
          </>}
        </dl>
      </details>
    </div>
  )
}
