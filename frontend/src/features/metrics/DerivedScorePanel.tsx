import type { ComponentProps } from 'react'
import DerivedScoreCard from './components/DerivedScoreCard'
import { useMetricPanelScroll } from './hooks/useMetricPanelScroll'

export default function DerivedScorePanel(props: ComponentProps<typeof DerivedScoreCard>): JSX.Element {
  const panel = useMetricPanelScroll(props.active ?? true, props.presentationResetKey)
  return (
    <div ref={panel} className="derived-panel h-full flex flex-col overflow-auto scrollbar-thin">
      <DerivedScoreCard {...props} />
    </div>
  )
}
