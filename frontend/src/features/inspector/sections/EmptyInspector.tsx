import { platformModifier } from '../../../lib/keyboard'

export function EmptyInspector(): JSX.Element {
  return (
    <div className="inspector-empty">
      <h2>Inspector</h2>
      <p>Select an image to see details.</p>
      <p className="inspector-compare-hint">{platformModifier()}-click a second image to compare.</p>
    </div>
  )
}
