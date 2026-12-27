import { useEffect, useId, useState } from 'react'

export async function copyToClipboard(
  text: string,
  clipboard?: Pick<Clipboard, 'writeText'> | null,
): Promise<boolean> {
  try {
    // A browser policy can deny the property lookup as well as the write.
    const target = clipboard === undefined ? globalThis.navigator?.clipboard : clipboard
    if (!target) return false
    await target.writeText(text)
    return true
  } catch {
    return false
  }
}

type CopyState = { key: string, status: 'copying' | 'copied' | 'failed' }

export function useClipboardCopy() {
  const [state, setState] = useState<CopyState | null>(null)
  const copying = state?.status === 'copying'

  useEffect(() => {
    if (state?.status !== 'copied') return
    const timeout = window.setTimeout(() => setState(null), 1500)
    return () => window.clearTimeout(timeout)
  }, [state])

  async function copy(text: string, key = text) {
    if (copying || !text) return
    setState({ key, status: 'copying' })
    setState({ key, status: await copyToClipboard(text) ? 'copied' : 'failed' })
  }

  return { copy, copying, state }
}

function revealFallback(element: HTMLDivElement | null) {
  if (element?.previousElementSibling === document.activeElement) element.scrollIntoView({ block: 'nearest' })
}

export function ClipboardFallback({ label, text, recovery }: {
  label: 'Launch command' | 'Image path' | 'Folder link' | 'Image link' | 'View link' | 'Inspector value'
  text: string
  recovery?: string
}) {
  const errorId = useId()
  const field = label === 'Image path' ? 'path' : label === 'Launch command' ? 'command' : 'link'
  const defaultRecovery = label === 'Inspector value' ? 'Copy the selected text.'
    : field === 'link' ? 'Copy the selected link.' : `Select the ${field} to copy it.`
  return (
    <div className="clipboard-fallback" ref={revealFallback}>
      <span role="alert" id={errorId}>Couldn’t access the clipboard. {recovery ?? defaultRecovery}</span>
      <textarea
        readOnly
        aria-label={label}
        aria-describedby={errorId}
        className="ui-textarea"
        value={text}
        onFocus={(event) => event.currentTarget.select()}
        onKeyUp={(event) => {
          // WebKit can collapse the focus selection before Tab is released.
          if (event.key === 'Tab') event.currentTarget.select()
        }}
        onMouseUp={(event) => {
          // Keep the full selection on a tap, and allow a partial drag selection.
          const field = event.currentTarget
          if (event.button === 0 && field.selectionStart === 0 && field.selectionEnd === field.value.length) {
            event.preventDefault()
          }
        }}
      />
    </div>
  )
}
