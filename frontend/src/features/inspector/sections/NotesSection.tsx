import { useId, useLayoutEffect, useRef, useState, type ClipboardEvent, type InputHTMLAttributes, type KeyboardEvent } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { applyTagChanges, type PendingSidecarEdit } from '../../../api/items'
import { useLatestRef } from '../../../shared/hooks/useLatestRef'
import { FilenameText } from '../../../shared/ui/FilenameText'
import { parseSidecarTags, pastedTagList, sharedTagChanges, type previousValues } from '../hooks/sidecarDraftGuards'
import { holdEditorKey } from '../hooks/useEditorInterruption'
import { useInspectorMetadataDisclosure } from '../hooks/useInspectorMetadataDisclosure'
import type { InspectorWidgetId } from '../model/inspectorWidgetOrder'
import { CopyRow } from './CopyRow'
import { InspectorSection } from './InspectorSection'
import { ReviewAction, type ReadDecision } from './ReviewAction'

interface NotesSectionProps {
  open: boolean
  onToggle: () => void
  editorKey: string
  onEditorRemoved: () => void
  editing: boolean
  multi: boolean
  mixedNotes?: boolean
  mixedTags?: boolean
  retryingLoad: boolean
  onRetryLoad: () => void
  review?: {
    paths: string[]
    selection: string[]
    remaining: number
    fields: PendingSidecarEdit['fields']
    previous?: ReturnType<typeof previousValues>
    saved?: PendingSidecarEdit['conflict']
  }
  saveFailed?: boolean
  recovered?: boolean
  showConflictBanner: boolean
  readDecision: ReadDecision
  onApplyConflict: () => void
  onKeepTheirs: () => void
  notes: string
  onNotesChange: (value: string) => void
  tags: string
  onTagsChange: (value: string) => void
  onCommit: () => void
  readOnly?: boolean
  copiedField: string | null
  onCopyInfo: (key: string, text: string, isCurrent: () => boolean) => void
  disabled?: boolean
  statusMessage?: string | null
  sortableId?: InspectorWidgetId
  sortableEnabled?: boolean
}

function AnnotationValues({
  notes, tags, mixedNotes, mixedTags, copiedField, onCopyInfo,
}: Pick<NotesSectionProps, 'notes' | 'tags' | 'mixedNotes' | 'mixedTags' | 'copiedField' | 'onCopyInfo'>) {
  const latest = useLatestRef({ notes, tags })
  function value(id: 'notes' | 'tags', label: string, text: string, empty: string) {
    if (!text) return (
      <dl className="inspector-static-value text-muted select-text">
        <dt className="ui-kv-label">{label}</dt>
        <dd>{empty}</dd>
      </dl>
    )
    const quote = !text.trim() || text === 'Mixed' || text === 'None'
    // The same image can receive new text while a clipboard request or
    // its confirmation is live. Only the copied value owns that feedback.
    const feedbackKey = `${id}:${text}`
    return (
      <CopyRow
        kind="annotation"
        id={id}
        label={label}
        value={quote ? JSON.stringify(text) : text}
        copyText={text}
        copied={copiedField === feedbackKey}
        onCopy={(raw) => onCopyInfo(feedbackKey, raw, () => latest.current[id] === raw)}
      />
    )
  }
  return (
    <>
      {value('notes', 'Notes', notes, mixedNotes ? 'Mixed' : 'None')}
      {value('tags', mixedTags ? 'Shared tags' : 'Tags', tags, 'None')}
    </>
  )
}

// Fold only the shared beginning. Keep a little context and every difference,
// even when the first changed word follows a long paragraph or blank lines.
function previewStart(mine: string, theirs: string): number {
  let end = 0
  while (end < mine.length && mine[end] === theirs[end]) end++
  const prefix = mine.slice(0, end)
  if (end <= 16 && !/[\r\n]/.test(prefix)) return 0
  // Leave a word on the shorter side when one person only appended text.
  const append = end === mine.length || end === theirs.length
  const context = prefix.match(append ? /\S{1,8}\s?$/u : /\S{0,8}$/u)?.[0] ?? ''
  return end - context.length
}

type ReviewProps = NonNullable<NotesSectionProps['review']> & { id: string; alert: JSX.Element }

const fieldList = new Intl.ListFormat('en')

function reviewScope(fields: ReviewProps['fields']) {
  const names = []
  if (fields.notes !== undefined) names.push('notes')
  if (fields.tags !== undefined) names.push('tags')
  if (fields.star !== undefined) names.push('rating')
  const label = fieldList.format(names)
  return label.charAt(0).toUpperCase() + label.slice(1)
}

function reviewRows({ fields, saved, previous }: ReviewProps, expanded: boolean) {
  const rows: [label: string, value: string | null, inline?: boolean][] = []
  let hasPreview = false
  let previousCount = 0
  function compare(name: 'notes' | 'tags' | 'rating', mine: string, theirs = '') {
    // A recovered replacement can differ from the original by one final
    // word or space, just like a conflict with another reviewer.
    const other = saved ? theirs : previous?.[name]
    const different = typeof other === 'string' && other !== mine
    const start = different ? previewStart(mine, other) : 0
    const spacing = different && mine.replace(/\s/g, '') === other.replace(/\s/g, '')
    if (start || spacing) hasPreview = true
    function display(value: string) {
      if (expanded) return value
      const text = value.slice(start)
      // Only expose whitespace when the two versions would otherwise look identical.
      const visible = spacing ? text.replace(/ /g, '·').replace(/\t/g, '→').replace(/\r?\n/g, '↩') : text
      return start ? `…\u00a0${visible}` : visible
    }
    rows.push([`Your ${name}`, display(mine), name === 'rating'])
    if (other !== undefined && (saved || other !== mine)) {
      rows.push([`${saved ? 'Their' : 'Previous'} ${name}`, other === null ? null : display(other), name === 'rating'])
      if (!saved) previousCount++
    }
  }
  // A long note shouldn't push the entire rating comparison below the fold.
  if (fields.star !== undefined) {
    compare('rating', String(fields.star ?? 'Unrated'), String(saved?.star ?? 'Unrated'))
  }
  if (fields.tags) {
    if (saved || Array.isArray(fields.tags)) {
      compare('tags', applyTagChanges(saved?.tags ?? [], fields.tags).join(', '), saved?.tags.join(', '))
    } else {
      if (fields.tags.add.length) rows.push(['Add tags', fields.tags.add.join(', ')])
      if (fields.tags.remove.length) rows.push(['Remove tags', fields.tags.remove.join(', ')])
    }
  }
  if (fields.notes !== undefined) compare('notes', fields.notes, saved?.notes)
  return { rows, hasPreview, paired: !!saved || (previousCount > 0 && rows.length === 2 * previousCount) }
}

function ReviewValues(props: ReviewProps) {
  const { id, alert, paths, selection } = props
  const single = selection.length === 1
  const owner = single ? selection[0] : paths.length === 1 ? paths[0] : undefined
  const { ref, clipped, expanded, toggle } = useInspectorMetadataDisclosure(owner ?? '')
  const region = useRef<HTMLDivElement>(null)
  const [listOpen, setListOpen] = useState(false)
  const draftScroll = useRef(0)
  const group = paths.length > 1
  const listing = listOpen && group
  useLayoutEffect(() => {
    if (region.current) region.current.scrollTop = listing ? 0 : draftScroll.current
  }, [listing])
  const { rows, hasPreview, paired } = reviewRows(props, expanded)
  const Chevron = listing ? ChevronDown : ChevronRight
  const textAction = expanded ? 'Show changes' : 'Show full text'
  return (
    <div ref={region} id={id} role="region" aria-label="Changes to review" tabIndex={0}
      aria-description={owner ?? `${paths.length.toLocaleString()} images`}
      className="min-h-0 flex-1 overflow-auto scrollbar-thin text-text select-text leading-4 space-y-0.5">
      <div className="notes-review-heading" data-group-preview={group && hasPreview || undefined}>
        {alert}
        {!listing && (hasPreview || clipped) && (
          <button type="button" className="notes-context btn btn-xs btn-ghost"
            aria-label={group ? textAction : undefined}
            aria-expanded={expanded} aria-controls={`${id}-values`}
            onClick={() => {
              if (region.current) region.current.scrollTop = 0
              toggle()
            }}>
            {group ? expanded ? 'Changes' : 'Full text'
              : hasPreview ? textAction : expanded ? 'Collapse path' : 'Show full path'}
          </button>
        )}
        {group && (
          <button type="button" className="notes-context btn btn-xs btn-ghost"
            aria-expanded={listing} aria-controls={`${id}-paths`}
            onClick={() => {
              if (!listing) draftScroll.current = region.current?.scrollTop ?? 0
              setListOpen(!listing)
            }}>
            <Chevron size={14} aria-hidden />{paths.length.toLocaleString()} images
          </button>
        )}
      </div>
      <ul id={`${id}-paths`} aria-label="Images to review" hidden={!listing}>
        {listing && paths.map((path) => <li key={path} dir="auto">{path}</li>)}
      </ul>
      <div ref={ref} id={`${id}-values`} hidden={listing} className="space-y-0.5">
        {!single && owner && (
          <div data-clamp dir="auto" title={owner} aria-hidden
            className={expanded ? undefined : 'truncate'}>
            {expanded ? owner : <FilenameText name={owner} keepQualifier />}
          </div>
        )}
        <dl className={paired ? 'notes-compare grid grid-cols-2 gap-x-3 gap-y-0.5' : 'notes-compare grid grid-cols-[auto_minmax(0,1fr)] gap-x-2'}>
          {rows.map(([label, value, inline]) => (
            <div key={label} className={!paired ? 'col-span-full grid grid-cols-subgrid items-start'
              : inline ? 'flex flex-wrap gap-x-1' : 'min-w-0'}>
              <dt className="text-muted">{label}</dt>
              <dd dir="auto" className="whitespace-pre-wrap">{value || (
                <i className="text-muted">{value === null ? 'Varies by image' : 'Empty'}</i>
              )}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  )
}

function handleEditorKey(
  event: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>, editing: boolean, commit: () => void,
) {
  if (event.currentTarget.readOnly || event.defaultPrevented) return
  const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
  const mod = event.ctrlKey || event.metaKey
  if (event.key === 'Escape') {
    // Escape must never blur a draft into a save. Once clean, leave the
    // field so the next keystroke can navigate or close the viewer.
    event.stopPropagation()
    if (!editing && !composing && !mod && !event.shiftKey && !event.altKey && !event.repeat) {
      event.preventDefault()
      event.currentTarget.blur()
    }
    return
  }
  if (event.shiftKey || event.altKey || composing) return
  const enter = event.key === 'Enter' && (mod || event.currentTarget instanceof HTMLInputElement)
  if (!enter && !(mod && event.key.toLowerCase() === 's')) return
  event.preventDefault()
  if (!event.repeat) commit()
}

type TagInputProps = Pick<NotesSectionProps, 'tags' | 'editing' | 'onTagsChange' | 'onCommit'> & InputHTMLAttributes<HTMLInputElement>

function TagInput({ tags, editing, onTagsChange, onCommit, ...props }: TagInputProps) {
  // Reformatting a focused input moves its caret and breaks native Undo.
  // Preserve the submitted spelling until blur or a real change to the tags.
  const [submitted, setSubmitted] = useState<string | null>(null)
  let value = tags
  if (submitted !== null && submitted !== tags) {
    const changes = sharedTagChanges(tags, parseSidecarTags(submitted))
    if (!changes.add.length && !changes.remove.length) value = submitted
  }

  function edit(next: string) {
    setSubmitted(null)
    onTagsChange(next)
  }

  function save(text: string | null) {
    setSubmitted(text)
    onCommit()
  }

  function pasteTags(event: ClipboardEvent<HTMLInputElement>) {
    if (props.readOnly) return
    const text = event.clipboardData.getData('text/plain')
    const input = event.currentTarget
    const start = input.selectionStart ?? 0
    const end = input.selectionEnd ?? start
    const inserted = pastedTagList(text, input.value, start, end)
    if (inserted === null) return
    event.preventDefault()
    if (!inserted) return
    // Native insertion keeps Undo available for the reformatted list.
    if (document.activeElement === input && document.execCommand?.('insertText', false, inserted)) return
    input.setRangeText(inserted, start, end, 'end')
    edit(input.value)
  }

  return (
    <input
      {...props}
      value={value}
      onChange={(e) => edit(e.currentTarget.value)}
      onKeyDown={(e) => handleEditorKey(e, editing, () => save(e.currentTarget.value))}
      onPaste={pasteTags}
      onBlur={(e) => { if (!e.currentTarget.disabled) save(null) }}
      enterKeyHint="done"
      autoCapitalize="none"
      autoCorrect="off"
      spellCheck={false}
      aria-keyshortcuts={props.readOnly ? undefined : 'Enter Control+S Meta+S'}
    />
  )
}

export function NotesSection({
  open,
  onToggle,
  editorKey,
  onEditorRemoved,
  editing,
  multi,
  mixedNotes = false,
  mixedTags = false,
  retryingLoad,
  onRetryLoad,
  review,
  showConflictBanner,
  saveFailed = false,
  recovered = false,
  readDecision,
  onApplyConflict,
  onKeepTheirs,
  notes,
  onNotesChange,
  tags,
  onTagsChange,
  onCommit,
  readOnly = false,
  copiedField,
  onCopyInfo,
  disabled = false,
  statusMessage = null,
  sortableId,
  sortableEnabled = false,
}: NotesSectionProps): JSX.Element {
  const errorId = useId()
  const notesId = useId()
  const tagsId = useId()
  const reviewId = useId()
  const scopeId = review ? `${reviewId}-scope` : undefined
  const reviewPath = review?.paths[0] ?? editorKey
  const group = review && review.paths.length > 1 ? `${review.paths.length.toLocaleString()} edits` : null
  const returnField = review?.fields.tags !== undefined && review.fields.notes === undefined ? tagsId : notesId
  const editorFocus = useRef<{ owner: string; field: string; writing?: boolean; movedAway?: boolean } | null>(null)
  useLayoutEffect(() => () => {
    const previous = editorFocus.current
    if (previous?.owner === editorKey && previous.writing && !previous.movedAway) onEditorRemoved()
  }, [editorKey, onEditorRemoved])

  useLayoutEffect(() => {
    const previous = editorFocus.current
    if (!previous) return
    if (!open || previous.owner !== editorKey) {
      editorFocus.current = null
      return
    }
    if (statusMessage) return
    // A peer reorder can temporarily disable the focused editor. A click
    // on the page background also counts as leaving it, even with no focus.
    if (disabled) {
      const cancel = () => { previous.movedAway = true }
      // Inert fields lose DOM focus to the page. A pending Backspace must
      // never navigate to the parent folder or commit the unfinished note.
      const holdEditorKeys = (event: globalThis.KeyboardEvent) => {
        if (!previous.movedAway && event.target === document.body) holdEditorKey(event)
      }
      const events = new AbortController()
      const options = { capture: true, signal: events.signal }
      document.addEventListener('pointerdown', cancel, options)
      document.addEventListener('focusin', cancel, options)
      document.addEventListener('keydown', holdEditorKeys, options)
      return () => events.abort()
    }
    if (previous.movedAway) {
      editorFocus.current = null
      // Finish the deliberate blur save only after checking membership.
      if (!showConflictBanner) onCommit()
      return
    }
    // Firefox and WebKit can leave the just-disabled field focused until
    // after layout. A different active control always keeps its focus.
    const active = document.activeElement
    if (active !== document.body && !(active?.id === previous.field && active.matches(':disabled'))) return
    const target = document.getElementById(showConflictBanner ? reviewId : previous.field)
    if (showConflictBanner) target?.closest('.notes-conflict')?.scrollIntoView({ block: 'center' })
    target?.focus()
  }, [open, disabled, editorKey, showConflictBanner, statusMessage, reviewId, reviewPath, review?.saved?.version, onCommit])

  function resolve(action: () => void) {
    editorFocus.current = { owner: editorKey, field: returnField }
    action()
  }

  const loadError = statusMessage && !showConflictBanner && (
    <div className="inspector-error">
      <div id={errorId} role="alert">Couldn’t load notes or tags.</div>
      <button
        className="btn btn-sm self-start"
        type="button"
        aria-busy={retryingLoad || undefined}
        aria-disabled={retryingLoad || undefined}
        onClick={retryingLoad ? undefined : () => resolve(onRetryLoad)}
      >
        Retry loading
      </button>
    </div>
  )
  const section = { title: 'Notes & Tags', open, onToggle, sortableId, sortableEnabled }
  const slot = {
    'data-inspector-terminal-error': statusMessage ? 'true' : 'false',
    'data-inspector-conflict-slot': 'notes',
  }
  if (readOnly && !showConflictBanner) {
    const empty = !loadError && !notes && !tags && !mixedNotes && !mixedTags
    return (
      <InspectorSection {...section} empty={empty ? { id: notesId, text: 'No notes or tags' } : undefined}>
        <div {...slot} id={notesId} tabIndex={-1} role="group" aria-label={section.title}
          className="notes-slot inspector-rows inspector-annotations"
          // A peer can clear the focused row. The group and its empty
          // status share a focus target, as they do after a successful retry.
          onFocusCapture={() => { editorFocus.current = { owner: editorKey, field: notesId } }}
          onBlurCapture={() => { editorFocus.current = null }}
        >
          {loadError || (
            <AnnotationValues
              notes={notes}
              tags={tags}
              mixedNotes={mixedNotes}
              mixedTags={mixedTags}
              copiedField={copiedField}
              onCopyInfo={onCopyInfo}
            />
          )}
        </div>
      </InspectorSection>
    )
  }

  const reviewAlert = (
    <div role={recovered ? 'status' : 'alert'} id={errorId}>
      {recovered ? group ? 'Recovered' : 'Recovered edits' : saveFailed ? 'Save failed.' : 'Conflicting edits'}
    </div>
  )
  return (
    <InspectorSection {...section}>
      <div {...slot} className="relative"
        onFocusCapture={({ target }) => {
          const field = target.id === tagsId || target.id === notesId ? target.id : returnField
          editorFocus.current = { owner: editorKey, field, writing: field === target.id }
        }}
        onBlurCapture={({ target }) => {
          // Disabling a field for a review or membership check can fire
          // blur. Only a deliberate departure ends the edit.
          if (!target.matches(':disabled')) editorFocus.current = null
        }}
      >
        <div className="notes-slot">
          <label className="ui-label" htmlFor={notesId} id={`${notesId}-label`}>
            {multi && !readOnly ? 'Replace notes on all selected images' : 'Notes'}
          </label>
          {/* Native undo history belongs to the presented selection. */}
          <textarea
            key={editorKey}
            id={notesId}
            className="ui-textarea inspector-input w-full scrollbar-thin"
            placeholder={statusMessage ? '' : mixedNotes ? 'Mixed notes' : readOnly ? 'No notes' : 'Add notes'}
            value={notes}
            onChange={(e) => onNotesChange(e.target.value)}
            onKeyDown={(e) => handleEditorKey(e, editing, onCommit)}
            aria-keyshortcuts={readOnly ? undefined : 'Control+Enter Meta+Enter Control+S Meta+S'}
            onBlur={(e) => { if (!e.currentTarget.disabled) onCommit() }}
            disabled={disabled || showConflictBanner}
            readOnly={readOnly}
            aria-label={multi ? 'Notes for selected items' : 'Notes'}
            aria-describedby={statusMessage || showConflictBanner ? errorId : multi && !readOnly ? `${notesId}-label` : undefined}
          />
          {loadError}
        </div>
        <label className="block mt-2" htmlFor={tagsId}>
          <span className="ui-label" id={`${tagsId}-label`}>{mixedTags ? 'Tags on all selected images' : 'Tags'}</span>
          <TagInput
            key={editorKey}
            editing={editing}
            id={tagsId}
            className="ui-input inspector-input w-full"
            placeholder={statusMessage ? '' : mixedTags ? 'No shared tags' : readOnly ? 'No tags' : 'Separate tags with commas'}
            tags={tags}
            onTagsChange={onTagsChange}
            onCommit={onCommit}
            disabled={disabled || showConflictBanner}
            readOnly={readOnly}
            aria-label={multi ? 'Tags for selected items' : 'Tags'}
            aria-describedby={statusMessage || showConflictBanner ? errorId : mixedTags ? `${tagsId}-label` : undefined}
          />
        </label>
        {/* Start each review at the filename, away from the last decision button. */}
        {showConflictBanner && (
          <div key={reviewPath} className="notes-conflict">
            {review ? <ReviewValues id={reviewId} alert={reviewAlert} {...review} /> : reviewAlert}
            {/* A peer can add an entirely new field below the visible comparison. */}
            {review && (
              <div id={scopeId} role="status" aria-atomic="true" className="notes-review-scope">
                <span>{reviewScope(review.fields)}</span>
                {review.remaining > 0 && (
                  <span className="text-muted">{review.remaining.toLocaleString()} more {review.remaining === 1 ? 'edit' : 'edits'}</span>
                )}
              </div>
            )}
            <div className="grid grid-cols-2 gap-3">
              <ReviewAction data-resolve-edit readDecision={readDecision} aria-describedby={scopeId} disabled={readOnly}
                onClick={() => resolve(onApplyConflict)}>
                {group ? `${recovered ? 'Save' : 'Retry'} ${group}` : recovered ? 'Save changes' : saveFailed ? 'Retry save' : 'Keep mine'}
              </ReviewAction>
              <ReviewAction data-resolve-edit readDecision={readDecision} aria-describedby={scopeId} quiet={saveFailed}
                onClick={() => resolve(onKeepTheirs)}>
                {group ? `Discard ${group}` : saveFailed ? 'Discard edits' : 'Keep theirs'}
              </ReviewAction>
            </div>
          </div>
        )}
      </div>
    </InspectorSection>
  )
}
