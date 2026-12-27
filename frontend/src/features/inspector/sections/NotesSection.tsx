import { useId, useLayoutEffect, useRef, useState, type ClipboardEvent, type InputHTMLAttributes, type KeyboardEvent } from 'react'
import { applyTagChanges, type PendingSidecarEdit } from '../../../api/items'
import { FilenameText } from '../../../shared/ui/FilenameText'
import { parseSidecarTags, pastedTagList, sharedTagChanges } from '../hooks/sidecarDraftGuards'
import { useInspectorMetadataDisclosure } from '../hooks/useInspectorMetadataDisclosure'
import type { InspectorWidgetId } from '../model/inspectorWidgetOrder'
import { CopyRow } from './CopyRow'
import { InspectorSection } from './InspectorSection'
import { ReviewAction } from './ReviewAction'

interface NotesSectionProps {
  open: boolean
  onToggle: () => void
  editorKey: string
  multi: boolean
  mixedNotes?: boolean
  mixedTags?: boolean
  retryingLoad: boolean
  onRetryLoad: () => void
  review?: {
    paths: string[]
    selection: string[]
    fields: PendingSidecarEdit['fields']
    saved?: PendingSidecarEdit['conflict']
  }
  saveFailed?: boolean
  showConflictBanner: boolean
  onApplyConflict: () => void
  onKeepTheirs: () => void
  notes: string
  onNotesChange: (value: string) => void
  tags: string
  onTagsChange: (value: string) => void
  onCommit: () => void
  readOnly?: boolean
  copiedField: string | null
  onCopyInfo: (key: string, text: string) => void
  disabled?: boolean
  statusMessage?: string | null
  sortableId?: InspectorWidgetId
  sortableEnabled?: boolean
}

function AnnotationValues({
  notes, tags, mixedNotes, mixedTags, copiedField, onCopyInfo,
}: Pick<NotesSectionProps, 'notes' | 'tags' | 'mixedNotes' | 'mixedTags' | 'copiedField' | 'onCopyInfo'>) {
  function value(id: string, label: string, text: string, empty: string) {
    if (!text) return (
      <dl className="inspector-static-value text-muted select-text">
        <dt className="ui-kv-label">{label}</dt>
        <dd>{empty}</dd>
      </dl>
    )
    const quote = !text.trim() || text === 'Mixed' || text === 'None'
    return (
      <CopyRow
        kind="annotation"
        id={id}
        label={label}
        value={quote ? JSON.stringify(text) : text}
        copyText={text}
        copied={copiedField === id}
        onCopy={(raw) => onCopyInfo(id, raw)}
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

function reviewRows({ fields, saved }: ReviewProps, expanded: boolean) {
  const rows: [string, string][] = []
  let hasPreview = false
  function compare(name: string, mine: string, theirs = '') {
    const start = saved ? previewStart(mine, theirs) : 0
    const spacing = saved && mine !== theirs && mine.replace(/\s/g, '') === theirs.replace(/\s/g, '')
    if (start || spacing) hasPreview = true
    function display(value: string) {
      if (expanded) return value
      const text = value.slice(start)
      // Only expose whitespace when the two versions would otherwise look identical.
      const visible = spacing ? text.replace(/ /g, '␣').replace(/\t/g, '⇥').replace(/\r?\n/g, '↵') : text
      return start ? `…\u00a0${visible}` : visible
    }
    rows.push([`Your ${name}`, display(mine)])
    if (saved) rows.push([`Their ${name}`, display(theirs)])
  }
  if (fields.notes !== undefined) compare('notes', fields.notes, saved?.notes)
  if (fields.tags) {
    if (saved || Array.isArray(fields.tags)) {
      compare('tags', applyTagChanges(saved?.tags ?? [], fields.tags).join(', '), saved?.tags.join(', '))
    } else {
      if (fields.tags.add.length) rows.push(['Add tags', fields.tags.add.join(', ')])
      if (fields.tags.remove.length) rows.push(['Remove tags', fields.tags.remove.join(', ')])
    }
  }
  if (fields.star !== undefined) {
    compare('rating', String(fields.star ?? 'Unrated'), String(saved?.star ?? 'Unrated'))
  }
  return { rows, hasPreview }
}

function ReviewValues(props: ReviewProps) {
  const { id, alert, paths, selection, saved } = props
  const single = selection.length === 1
  const owner = single ? selection[0] : paths.length === 1 ? paths[0] : undefined
  const { ref, clipped, expanded, toggle } = useInspectorMetadataDisclosure(owner ?? '')
  const region = useRef<HTMLDivElement>(null)
  const { rows, hasPreview } = reviewRows(props, expanded)
  return (
    <div ref={region} id={id} role="region" aria-label="Changes to review" tabIndex={0}
      aria-description={owner}
      className="min-h-0 flex-1 overflow-auto scrollbar-thin text-text select-text space-y-1">
      <div className="notes-review-heading">
        {alert}
        {(hasPreview || clipped) && (
          <button type="button" className="notes-context btn btn-xs btn-ghost"
            aria-expanded={expanded} aria-controls={`${id}-values`}
            onClick={() => {
              if (region.current) region.current.scrollTop = 0
              toggle()
            }}>
            {hasPreview
              ? expanded ? 'Show changes' : 'Show full text'
              : expanded ? 'Collapse path' : 'Show full path'}
          </button>
        )}
      </div>
      <div ref={ref} id={`${id}-values`} className="space-y-1">
        {!single && owner && (
          <div data-clamp dir="auto" title={owner} aria-hidden
            className={expanded ? undefined : 'truncate'}>
            {expanded ? owner : <FilenameText name={owner} keepQualifier />}
          </div>
        )}
        {paths.length > 1 && (
          <details>
            <summary className="cursor-pointer">{paths.length} images</summary>
            <ul>{paths.map((path) => <li key={path}>{path}</li>)}</ul>
          </details>
        )}
        <dl className={saved ? 'notes-compare grid grid-cols-2 gap-x-3 gap-y-1' : 'grid grid-cols-[auto_1fr] gap-x-2'}>
          {rows.map(([label, value]) => (
            <div key={label} className={saved ? 'min-w-0' : 'contents'}>
              <dt className="text-muted">{label}</dt>
              <dd dir="auto" className="whitespace-pre-wrap">{value || <i className="text-muted">Empty</i>}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  )
}

function handleEditorKey(event: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>, commit: () => void) {
  if (event.currentTarget.readOnly || event.defaultPrevented) return
  if (event.key === 'Escape') {
    // Closing a temporary Inspector blurs and saves the draft. Leave Escape
    // with the editor, including native IME cancellation.
    event.stopPropagation()
    return
  }
  if (event.shiftKey || event.altKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
  const mod = event.ctrlKey || event.metaKey
  const enter = event.key === 'Enter' && (mod || event.currentTarget instanceof HTMLInputElement)
  if (!enter && !(mod && event.key.toLowerCase() === 's')) return
  event.preventDefault()
  if (!event.repeat) commit()
}

type TagInputProps = Pick<NotesSectionProps, 'tags' | 'onTagsChange' | 'onCommit'> & InputHTMLAttributes<HTMLInputElement>

function TagInput({ tags, onTagsChange, onCommit, ...props }: TagInputProps) {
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
    const text = event.clipboardData.getData('text/plain')
    if (props.readOnly || !/[\t\r\n]/.test(text)) return
    event.preventDefault()
    const input = event.currentTarget
    const start = input.selectionStart ?? 0
    const end = input.selectionEnd ?? start
    const inserted = pastedTagList(text, input.value, start, end)
    if (!inserted) return
    // Native insertion keeps the browser's undo history for a spreadsheet
    // paste. setRangeText is the fallback where insertText is unavailable.
    if (document.activeElement === input && document.execCommand?.('insertText', false, inserted)) return
    input.setRangeText(inserted, start, end, 'end')
    edit(input.value)
  }

  return (
    <input
      {...props}
      value={value}
      onChange={(e) => edit(e.currentTarget.value)}
      onKeyDown={(e) => handleEditorKey(e, () => save(e.currentTarget.value))}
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
  multi,
  mixedNotes = false,
  mixedTags = false,
  retryingLoad,
  onRetryLoad,
  review,
  showConflictBanner,
  saveFailed = false,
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
  const reviewPath = review?.paths[0] ?? editorKey
  const returnField = review?.fields.tags !== undefined && review.fields.notes === undefined ? tagsId : notesId
  const editorFocus = useRef<{ owner: string; field: string; movedAway?: boolean } | null>(null)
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
        if (previous.movedAway || event.target !== document.body || event.key === 'Tab') return
        event.stopPropagation()
        // Native Select All and Undo can also move the disabled caret.
        const modified = event.ctrlKey || event.metaKey
        if (!event.altKey && (!modified || /^(a|s|y|z|Enter)$/i.test(event.key))) event.preventDefault()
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
    <div role="alert" id={errorId}>{saveFailed ? 'Couldn’t save changes.' : 'Conflicting edits'}</div>
  )
  return (
    <InspectorSection {...section}>
      <div {...slot} className="relative"
        onFocusCapture={({ target }) => {
          const field = target.id === tagsId || target.id === notesId ? target.id : returnField
          editorFocus.current = { owner: editorKey, field }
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
            onKeyDown={(e) => handleEditorKey(e, onCommit)}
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
            <div className="grid grid-cols-2 gap-3">
              <ReviewAction disabled={readOnly} onClick={() => resolve(onApplyConflict)}>
                {saveFailed ? 'Retry save' : 'Keep mine'}
              </ReviewAction>
              <ReviewAction quiet={saveFailed} onClick={() => resolve(onKeepTheirs)}>
                {saveFailed ? 'Discard edits' : 'Keep theirs'}
              </ReviewAction>
            </div>
          </div>
        )}
      </div>
    </InspectorSection>
  )
}
