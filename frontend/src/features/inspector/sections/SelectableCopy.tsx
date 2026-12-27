import type { HTMLAttributes, MouseEvent } from 'react'

// A drag over a selectable button can end in click. Leave the selection
// and clipboard alone, while keeping keyboard activation available.
export function selectedTextOnClick(event: MouseEvent<HTMLElement>): boolean {
  const selection = event.detail > 0 ? window.getSelection() : null
  return !!selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)
}

// WebKit prevents drag selection inside native buttons even with
// user-select: text. Keep the text inline and use one copy action for
// pointer, keyboard and assistive technology.
export function SelectableCopy({ copy, ...props }: HTMLAttributes<HTMLSpanElement> & { copy: () => void }) {
  return (
    <span {...props} role="button" tabIndex={0}
      onClick={(event) => {
        if (!selectedTextOnClick(event)) copy()
      }}
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing) return
        if (event.key !== ' ' && event.key !== 'Enter') return
        event.preventDefault()
        if (!event.repeat) event.currentTarget.click()
      }}
    />
  )
}
