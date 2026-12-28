import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

export default function SettingsDetails({ label, children }: { label: string, children: ReactNode }) {
  const disclosure = useRef<HTMLDetailsElement>(null)
  useIsomorphicLayoutEffect(() => {
    const details = disclosure.current
    if (!details) return
    // The native toggle event can follow the first expanded paint. Keep
    // native keyboard and pointer behavior, but reveal the contents first.
    const observer = new MutationObserver(() => {
      if (details.open) details.scrollIntoView({ block: 'nearest' })
    })
    observer.observe(details, { attributeFilter: ['open'] })
    return () => observer.disconnect()
  }, [])
  return (
    <details ref={disclosure} className="settings-details">
      <summary>{label}<ChevronDown className="disclosure-caret" size={16} aria-hidden /></summary>
      {children}
    </details>
  )
}
