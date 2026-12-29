import { LayoutDashboard, LayoutGrid } from 'lucide-react'
import type { ViewMode } from '../../../lib/types'

const layouts = [
  { mode: 'grid', label: 'Grid', Icon: LayoutGrid },
  { mode: 'adaptive', label: 'Justified rows', Icon: LayoutDashboard },
] as const

export default function LayoutButtons({ viewMode, onViewMode, drawer = false }: {
  viewMode?: ViewMode
  onViewMode?: (mode: ViewMode) => void
  drawer?: boolean
}) {
  return layouts.map(({ mode, label, Icon }) => (
    <button
      key={mode}
      type="button"
      className={drawer ? 'mobile-pill drawer-layout' : 'btn btn-icon'}
      data-toolbar-control={`${drawer ? 'drawer-' : ''}layout-${mode}`}
      aria-pressed={viewMode === mode}
      aria-label={drawer ? undefined : label}
      title={drawer ? undefined : label}
      onClick={() => onViewMode?.(mode)}
    >
      <Icon size={16} className={mode === 'adaptive' ? 'rotate-90' : undefined} aria-hidden />
      {drawer && label}
    </button>
  ))
}
