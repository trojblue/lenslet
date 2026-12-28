import { useCallback, useLayoutEffect, useRef, type Ref } from 'react'
import { Search, X } from 'lucide-react'

type SearchSelection = Pick<HTMLInputElement, 'selectionStart' | 'selectionEnd' | 'selectionDirection'>
type SearchFocusOptions = {
  mobile: boolean
  open: boolean
  disabled: boolean
  setOpen?: (open: boolean) => void
}

export function useSearchFocus({ mobile, open, disabled, setOpen }: SearchFocusOptions) {
  const input = useRef<HTMLInputElement | null>(null)
  const pending = useRef<SearchSelection | 'focus' | null>(null)
  // The desktop field and the narrow search row occupy different tab positions.
  // Save an active edit before React detaches the old field at the breakpoint.
  const inputRef = useCallback((node: HTMLInputElement | null) => {
    const old = input.current
    if (old && old === document.activeElement) {
      const { selectionStart, selectionEnd, selectionDirection } = old
      pending.current = { selectionStart, selectionEnd, selectionDirection }
    }
    input.current = node
  }, [])

  const focusSearch = useCallback(() => {
    if (mobile && !open && !disabled) {
      pending.current ??= 'focus'
      setOpen?.(true)
      return
    }
    const request = pending.current
    pending.current = null
    const field = input.current
    if (!field || disabled) return
    field.focus({ preventScroll: true })
    if (request && request !== 'focus') {
      field.setSelectionRange(request.selectionStart, request.selectionEnd, request.selectionDirection ?? undefined)
    }
  }, [mobile, open, disabled, setOpen])

  useLayoutEffect(() => {
    if (!mobile && open) setOpen?.(false)
    // A restored search URL may reveal the field without requesting focus.
    if (pending.current) focusSearch()
  }, [mobile, open, setOpen, focusSearch])

  return { inputRef, focusSearch }
}

type SearchFieldProps = {
  inputRef: Ref<HTMLInputElement>
  focusSearch: () => void
  mobile?: boolean
  value: string
  onChange: (value: string) => void
  onSubmit: (input: HTMLInputElement) => void
  visible: boolean
  disabled: boolean
  onClose?: () => void
}

export default function SearchField({
  inputRef, focusSearch, mobile = false, value, onChange, onSubmit, visible, disabled, onClose,
}: SearchFieldProps): JSX.Element {
  const interactive = visible && !disabled
  return (
    <div className={`toolbar-search ${visible ? '' : 'toolbar-control-hidden'}`}>
      <Search aria-hidden size={16} />
      <input
        data-toolbar-control={mobile ? 'search-mobile' : 'search-desktop'}
        ref={inputRef}
        aria-label="Search filename, tags, notes"
        aria-description="Press Enter to move to matching images."
        enterKeyHint="search"
        aria-keyshortcuts={interactive ? '/' : undefined}
        placeholder="Search"
        title={disabled ? 'Exit similarity to search' : value || undefined}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        // Firefox keeps an edited input scrolled to its last character on blur.
        onBlur={(event) => { event.currentTarget.scrollLeft = 0 }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return
          if ((event.key === 'Enter' || event.key === 'ArrowDown') &&
              !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
            event.preventDefault()
            event.stopPropagation()
            if (!event.repeat) onSubmit(event.currentTarget)
            return
          }
          if (event.key !== 'Escape') return
          event.stopPropagation()
          if (value) onChange('')
          else if (onClose) onClose()
          else event.currentTarget.blur()
        }}
        className={`input select-text ${mobile ? 'toolbar-search-input-mobile' : 'toolbar-search-input'}`}
        aria-hidden={!visible}
        disabled={!interactive}
        tabIndex={interactive ? 0 : -1}
      />
      {value && interactive ? (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => {
            onChange('')
            focusSearch()
          }}
        >
          <X size={16} aria-hidden />
        </button>
      ) : !mobile && !disabled && <kbd aria-hidden>/</kbd>}
    </div>
  )
}
