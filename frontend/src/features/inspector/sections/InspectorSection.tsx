import { useCallback, useId, useRef, type CSSProperties, type ReactNode } from 'react'
import { useSortable } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { ChevronDown, ChevronRight, GripVertical } from 'lucide-react'

interface InspectorSectionProps {
  title: string
  open: boolean
  onToggle: () => void
  sortableId?: string
  sortableEnabled?: boolean
  actions?: ReactNode
  empty?: { id?: string; text: string }
  children: ReactNode
  contentClassName?: string
}

export function InspectorSection({
  title,
  open,
  onToggle,
  sortableId,
  sortableEnabled = false,
  actions,
  empty,
  children,
  contentClassName,
}: InspectorSectionProps): JSX.Element {
  const bodyId = useId()
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } =
    useSortable({ id: sortableId ?? bodyId, disabled: !sortableEnabled })
  const sectionStyle: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
  }
  const Chevron = open ? ChevronDown : ChevronRight
  const header = useRef<HTMLDivElement>(null)
  const restoreFocus = useRef(false)
  // Sample at removal, since focus may have left Load or Retry while waiting.
  // Transfer it only if the header lost the focused control in this commit.
  const bindHeading = useCallback((node: HTMLElement | null) => {
    if (!node) {
      restoreFocus.current = header.current?.contains(document.activeElement) ?? false
      return
    }
    if (restoreFocus.current && document.activeElement === document.body) node.focus()
    restoreFocus.current = false
  }, [])

  return (
    <section
      ref={setNodeRef}
      style={sectionStyle}
      className="inspector-section"
      data-dragging={isDragging}
      data-inspector-section-id={sortableId}
    >
      <div className="inspector-section-header" ref={header}>
        {empty ? (
          <p ref={bindHeading} id={empty.id} tabIndex={-1} className="inspector-section-message">{empty.text}</p>
        ) : (
          <>
            <button
              ref={bindHeading}
              type="button"
              onClick={onToggle}
              aria-expanded={open}
              aria-controls={bodyId}
              className="inspector-section-title"
            >
              <Chevron size={15} aria-hidden />
              <span>{title}</span>
            </button>
            {actions && <div className="inspector-section-actions">{actions}</div>}
          </>
        )}
        {sortableEnabled && (
          <button
            ref={setActivatorNodeRef}
            type="button"
            className="inspector-grip"
            aria-label={`Reorder ${title}`}
            title={`Reorder ${title}`}
            {...attributes}
            {...listeners}
          >
            <GripVertical size={15} aria-hidden />
          </button>
        )}
      </div>
      {!empty && (
        <div id={bodyId} className={`inspector-section-body ${contentClassName ?? 'px-3 pb-3'}`} hidden={!open}>
          {children}
        </div>
      )}
    </section>
  )
}
