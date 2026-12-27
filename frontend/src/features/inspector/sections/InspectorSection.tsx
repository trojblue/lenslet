import { useId, type CSSProperties, type ReactNode } from 'react'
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

  return (
    <section
      ref={setNodeRef}
      style={sectionStyle}
      className="inspector-section"
      data-dragging={isDragging}
      data-inspector-section-id={sortableId}
    >
      <div className="inspector-section-header">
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
        <button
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
      </div>
      <div id={bodyId} className={`inspector-section-body ${contentClassName ?? 'px-3 pb-3'}`} hidden={!open}>
        {children}
      </div>
    </section>
  )
}
