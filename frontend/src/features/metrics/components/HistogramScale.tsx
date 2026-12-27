import { NumberText } from '../../../shared/ui/NumberText'
import { formatHistogramBounds, type Range } from '../model/histogram'

interface HistogramScaleProps {
  domain: Range
  count?: number
}

export default function HistogramScale({ domain, count }: HistogramScaleProps) {
  const [minimum, maximum] = formatHistogramBounds(domain)
  const single = domain.min === domain.max
  const total = count?.toLocaleString()
  const unit = count === 1 ? ' value' : ' values'
  const crowded = minimum.length + (single ? 0 : maximum.length) + (total?.length ?? 0) > 20
  const align = single ? 'justify-center' : 'justify-between'
  return (
    <div className={`flex w-full items-center ${align} gap-1 whitespace-nowrap text-[11px] text-muted tabular-nums tracking-[-0.02em]`}>
      {!single && <NumberText label={minimum} value={domain.min} />}
      {total && (
        <span className={crowded ? 'shrink-0 @max-[250px]:sr-only' : 'shrink-0'} title={total + unit}>
          {total}{unit}{single && <span aria-hidden="true"> at</span>}
        </span>
      )}
      <NumberText label={maximum} value={domain.max} />
    </div>
  )
}
