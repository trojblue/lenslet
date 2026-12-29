import { ArrowUp, SquareSplitHorizontal, X } from 'lucide-react'
import FolderName from '../../../features/folders/FolderName'
import Brand from '../Brand'

export type GalleryNavigation = {
  folder?: { path: string; name: string; openParent: () => void }
  onClearSelection: () => void
  selectionDisabled: boolean
  onCompare?: () => void
  onGoToPosition?: () => void
}

type GalleryScopeProps = {
  navigation?: GalleryNavigation
  count?: number
  total?: number
  selectedCount: number
}

export default function GalleryScope({ navigation, count, total, selectedCount }: GalleryScopeProps) {
  const amount = count?.toLocaleString()
  const denominator = count != null && total != null && total !== count ? `/ ${total.toLocaleString()}` : ''
  const unit = (total ?? count) === 1 ? 'item' : 'items'
  const label = amount && [amount, denominator, unit].filter(Boolean).join(' ')
  const folder = navigation?.folder
  const selected = selectedCount > 0 && navigation
  const selectionScope = selected && count != null && selectedCount < count
    ? `${amount} ${denominator ? 'matches' : 'items'}`
    : undefined
  const selectedAmount = selected && selectedCount.toLocaleString()
  return (
    <div className="toolbar-scope" data-selection={selected ? selectedCount : undefined}>
      {folder ? (
        <button
          type="button"
          className="toolbar-folder"
          title={`${folder.path}\nOpen parent folder (Backspace)`}
          aria-label={`Open parent folder of ${folder.name}`}
          onClick={folder.openParent}
        >
          <ArrowUp size={17} aria-hidden />
          <FolderName name={folder.name} />
        </button>
      ) : <Brand />}
      <button
        type="button"
        className="toolbar-count text-xs text-muted tabular-nums"
        title={count ? `${label}\nGo to position (G)` : label}
        aria-label={count ? `${label}, Go to position` : label}
        aria-haspopup="dialog"
        aria-keyshortcuts="G"
        disabled={!count}
        tabIndex={navigation?.onGoToPosition ? undefined : -1}
        aria-disabled={!navigation?.onGoToPosition || undefined}
        onClick={navigation?.onGoToPosition}
        style={folder && amount ? { width: `${amount.length}ch` } : undefined}
        aria-hidden={amount == null}
      >
        <span>
          {amount ?? '\u00a0'}
          {denominator && <> <span>{denominator}</span></>}
          {amount && ` ${unit}`}
        </span>
      </button>
      {selected && (
        <div className="gallery-actions" data-multiple={selectedCount > 1 || undefined}>
          <button
            type="button"
            data-toolbar-control="selection"
            className="gallery-tool gallery-selection"
            data-digits={String(selectedCount).length}
            aria-label={`Clear selection, ${selectedCount} selected`}
            aria-description={selectionScope}
            title={selectionScope
              ? `Clear selection (Esc)\n${selectedAmount} of ${selectionScope} selected`
              : `Clear selection (Esc)\n${selectedAmount} selected`}
            disabled={navigation.selectionDisabled}
            onClick={navigation.onClearSelection}
          >
            <span className="truncate">
              {selectedAmount}
              <span className="selection-label"> selected</span>
            </span>
            <X size={15} aria-hidden />
          </button>
          {selectedCount >= 2 && (
            <button
              type="button"
              data-toolbar-control="compare"
              className="gallery-tool gallery-compare"
              title="Compare selection (C)"
              aria-label="Compare selection"
              aria-keyshortcuts={navigation.onCompare ? 'C' : undefined}
              aria-haspopup="dialog"
              disabled={!navigation.onCompare}
              onClick={navigation.onCompare}
            >
              <SquareSplitHorizontal size={18} aria-hidden />
              <span>Compare</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}
