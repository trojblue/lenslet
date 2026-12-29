import { Component, Suspense, useEffect, useRef, type ComponentProps, type ReactNode } from 'react'
import { useDelayedVisibility } from '../../shared/hooks/useDelayedVisibility'
import { useModalFocusTrap } from '../../shared/hooks/useModalFocusTrap'
import { LAZY_SURFACE_LOADING_COPY_DELAY_MS, lazySurfaceMessage } from '../../shared/ui/lazySurface'
import { reviewTool } from '../boot/reviewTool'

const inspector = reviewTool('src/features/inspector/Inspector.tsx', () => import('../../features/inspector/Inspector'))
const compare = reviewTool('src/features/compare/CompareViewer.tsx', () => import('../../features/compare/CompareViewer'))

export function useReviewTools(showInspector: boolean, hasSelection: boolean) {
  // Preserve mounted state across disclosures. Wait for a selection before
  // warming optional tools so they don't compete with the first thumbnails.
  const mounted = useRef(showInspector)
  if (showInspector) mounted.current = true
  useEffect(() => {
    if (hasSelection) return scheduleLazySurfacePrefetch()
  }, [hasSelection])
  return mounted.current
}

function scheduleLazySurfacePrefetch(): () => void {
  const prefetch = () => {
    inspector.prefetch()
    compare.prefetch()
  }
  if (typeof window.requestIdleCallback === 'function') {
    const idleId = window.requestIdleCallback(prefetch, { timeout: 1_000 })
    return () => window.cancelIdleCallback(idleId)
  }
  const timeoutId = window.setTimeout(prefetch, 0)
  return () => window.clearTimeout(timeoutId)
}

type LazySurfaceBoundaryProps = {
  resetKey?: string
  fallback: ReactNode
  children: ReactNode
}

type LazySurfaceBoundaryState = {
  hasError: boolean
}

export class LazySurfaceBoundary extends Component<LazySurfaceBoundaryProps, LazySurfaceBoundaryState> {
  state: LazySurfaceBoundaryState = { hasError: false }

  static getDerivedStateFromError(): LazySurfaceBoundaryState {
    return { hasError: true }
  }

  componentDidUpdate(prevProps: LazySurfaceBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false })
    }
  }

  render(): ReactNode {
    if (this.state.hasError) return this.props.fallback
    return this.props.children
  }
}

type ToolStatusProps = {
  onRetry?: () => void
  allowReload?: boolean
  message: string
  onClose: () => void
  busy?: boolean
}

function ToolStatus({ message, busy = false, onClose, onRetry, allowReload, overlay }: ToolStatusProps & {
  overlay?: boolean
}) {
  const showLoadingCopy = useDelayedVisibility(busy, LAZY_SURFACE_LOADING_COPY_DELAY_MS)
  const visibleMessage = lazySurfaceMessage(message, busy, showLoadingCopy)
  return (
    <div
      className={`p-3 flex flex-col gap-2 text-sm text-muted ${overlay ? 'items-center text-center' : 'items-start'}`}
      data-lazy-surface={overlay ? 'overlay' : 'inspector'}
      data-loading-copy-visible={busy && showLoadingCopy ? 'true' : 'false'}
    >
      <span role="status">{visibleMessage}</span>
      <div className="flex flex-wrap gap-2">
        <button className="btn btn-sm" onClick={onClose} data-dismiss-overlay>Close</button>
        {onRetry && (
          <button className="btn btn-sm" onClick={event => {
            const stable = overlay
              ? event.currentTarget.closest<HTMLElement>('[role="dialog"]')
              : document.querySelector<HTMLElement>('#sidebar-right[data-temporary="true"] .sidebar-close')
                ?? document.querySelector<HTMLElement>('[data-toolbar-control="inspector"]')
            stable?.focus({ preventScroll: true })
            onRetry()
          }}>Retry</button>
        )}
        {allowReload && <button className="btn btn-sm" onClick={() => window.location.reload()}>Reload page</button>}
      </div>
    </div>
  )
}

function InspectorFallback({ visible = true, ...status }: ToolStatusProps & { visible?: boolean }) {
  return (
    <div
      className="app-right-panel inspector-panel col-start-3 row-start-2 border-l border-border bg-panel overflow-auto scrollbar-thin relative"
      data-inspector-panel
      aria-busy={status.busy || undefined}
      aria-hidden={!visible || undefined}
      hidden={!visible}
    >
      <ToolStatus {...status} />
    </div>
  )
}

export function OverlayFallback({ label, ...status }: ToolStatusProps & { label: string }) {
  const dialog = useRef<HTMLDivElement>(null)
  const handleKeyDown = useModalFocusTrap(dialog, { onEscape: status.onClose })
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={label}
      aria-busy={status.busy || undefined}
      ref={dialog}
      tabIndex={-1}
      className="toolbar-offset absolute inset-0 left-[var(--overlay-left)] right-[var(--overlay-right)] bg-panel z-viewer flex items-center justify-center"
      onKeyDown={handleKeyDown}
    >
      <ToolStatus {...status} overlay />
    </div>
  )
}

type InspectorProps = ComponentProps<typeof import('../../features/inspector/Inspector').default>
type CompareProps = ComponentProps<typeof import('../../features/compare/CompareViewer').default>

export function InspectorTool({ onClose, ...props }: InspectorProps & { onClose: () => void }) {
  const { Tool, attempt, onRetry } = inspector.useTool()
  const controls = { visible: props.visible, onClose }
  return (
    <LazySurfaceBoundary key={attempt}
      fallback={<InspectorFallback {...controls} message="Inspector could not load." onRetry={onRetry} allowReload={attempt > 0} />}>
      <Suspense fallback={<InspectorFallback {...controls} message="Loading inspector…" busy />}>
        <Tool {...props} />
      </Suspense>
    </LazySurfaceBoundary>
  )
}

export function CompareTool(props: CompareProps) {
  const { Tool, attempt, onRetry } = compare.useTool()
  const controls = { label: 'Compare images', onClose: props.onClose }
  return (
    <LazySurfaceBoundary key={attempt}
      fallback={<OverlayFallback {...controls} message="Compare could not load." onRetry={onRetry} allowReload={attempt > 0} />}>
      <Suspense fallback={<OverlayFallback {...controls} message="Loading images…" busy />}>
        <Tool {...props} />
      </Suspense>
    </LazySurfaceBoundary>
  )
}
