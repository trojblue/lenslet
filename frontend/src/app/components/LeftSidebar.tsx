import type { ReactNode } from 'react'
import { Calculator, ChartColumn, Folder } from 'lucide-react'
import ThemeSettingsMenu, { type GallerySettings } from '../../shared/ui/ThemeSettingsMenu'
import type { LeftTool } from '../layout/sidebarLayout'

const TOOLS = [
  { id: 'folders', title: 'Folders', label: 'Folders', Icon: Folder },
  { id: 'metrics', title: 'Metrics and filters', label: 'Metrics and Filters', Icon: ChartColumn },
  { id: 'derived', title: 'Derived score', label: 'Derived Score', Icon: Calculator },
] as const

type LeftSidebarProps = Record<LeftTool, ReactNode> & {
  visible: boolean
  leftTool: LeftTool
  contentOpen: boolean
  onToolChange: (tool: LeftTool) => void
  settings: GallerySettings
}

export default function LeftSidebar({
  visible,
  leftTool,
  contentOpen,
  onToolChange,
  settings,
  ...panels
}: LeftSidebarProps) {
  return (
    <div
      className="app-left-panel col-start-1 row-start-2 relative border-r border-border bg-panel overflow-visible"
      data-left-content-open={contentOpen ? 'true' : 'false'}
      data-left-rail-visible={visible ? 'true' : 'false'}
      hidden={!visible}
      aria-hidden={!visible || undefined}
      ref={element => element?.toggleAttribute('inert', !visible)}
    >
      <div className="tool-rail" role="group" aria-label="Gallery tools">
        {TOOLS.map(({ id, title, label, Icon }) => (
          <button
            key={id}
            className="rail-button"
            title={title}
            aria-label={label}
            aria-pressed={contentOpen && leftTool === id}
            onClick={() => onToolChange(id)}
          >
            <Icon size={20} strokeWidth={1.8} aria-hidden />
          </button>
        ))}
        <div className="flex-1" />
        <a
          className="rail-button"
          href="https://github.com/trojblue/lenslet"
          title="Lenslet on GitHub"
          aria-label="Lenslet on GitHub"
          target="_blank"
          rel="noreferrer"
        >
          <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M12 .5C5.73.5.5 5.74.5 12.02c0 5.1 3.29 9.42 7.86 10.95.58.11.79-.25.79-.56v-2.17c-3.2.7-3.88-1.55-3.88-1.55-.53-1.35-1.29-1.71-1.29-1.71-1.05-.72.08-.71.08-.71 1.16.08 1.78 1.2 1.78 1.2 1.03 1.77 2.71 1.26 3.37.96.1-.75.4-1.26.73-1.55-2.55-.29-5.23-1.29-5.23-5.74 0-1.27.45-2.31 1.19-3.13-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.18 1.19.92-.26 1.91-.39 2.89-.39.98 0 1.97.13 2.89.39 2.2-1.5 3.18-1.19 3.18-1.19.63 1.59.23 2.76.11 3.05.74.82 1.19 1.86 1.19 3.13 0 4.46-2.69 5.45-5.25 5.73.41.36.78 1.07.78 2.16v3.2c0 .31.21.67.8.56 4.56-1.53 7.85-5.85 7.85-10.95C23.5 5.74 18.27.5 12 .5z" />
          </svg>
        </a>
        <ThemeSettingsMenu {...settings} placement="sidebar" />
      </div>
      <div
        className="ml-12 h-full overflow-hidden"
        hidden={!contentOpen}
        aria-hidden={!contentOpen || undefined}
        ref={element => element?.toggleAttribute('inert', !contentOpen)}
      >
        {/* Each hidden tool keeps its drafts, selection and scroll position. */}
        {TOOLS.map(({ id }) => (
          <div
            key={id}
            className={id === 'folders' ? 'h-full flex flex-col' : 'h-full'}
            hidden={leftTool !== id}
            aria-hidden={leftTool !== id || undefined}
            ref={element => element?.toggleAttribute('inert', leftTool !== id)}
            data-left-tool-panel={id}
          >
            {panels[id]}
          </div>
        ))}
      </div>
    </div>
  )
}
