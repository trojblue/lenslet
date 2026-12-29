import { NumberText } from '../../../shared/ui/NumberText'
import { formatHistogramBounds, type Range } from '../model/histogram'

interface HistogramScaleProps {
  domain: Range
  count?: number
}

// Keep the compact ticks inside the plot while distinguishing rounded
// labels from exact scores and the bounds used by the range editor.
function tick(label: string, value: number) {
  return Number(label) === value ? label : `≈${label}`
}

export default function HistogramScale({ domain, count }: HistogramScaleProps) {
  const [minimum, maximum] = formatHistogramBounds(domain)
  const single = domain.min === domain.max
  const total = count?.toLocaleString()
  const unit = count === 1 ? ' value' : ' values'
  const align = single ? 'justify-center' : 'justify-between'
  return (
    <div className={`flex w-full items-center ${align} gap-1 whitespace-nowrap text-[11px] text-muted tabular-nums tracking-[-0.02em]`}>
      {!single && <NumberText label={tick(minimum, domain.min)} value={domain.min} />}
      {total && (
        <span className="shrink-0" title={total + unit}>
          {!single && <span aria-hidden="true" className="@max-[250px]:before:content-['n=']" />}
          {total}<span className={single ? undefined : '@max-[250px]:sr-only'}>{unit}</span>
          {single && <span aria-hidden="true"> at</span>}
        </span>
      )}
      <NumberText label={tick(maximum, domain.max)} value={domain.max} />
    </div>
  )
}
