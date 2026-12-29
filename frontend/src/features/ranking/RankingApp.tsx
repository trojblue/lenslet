import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { DndContext, DragOverlay, useDroppable } from '@dnd-kit/core'
import { SortableContext, rectSortingStrategy, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { ArrowUpToLine, ChevronLeft, ChevronRight, Download, Expand, LocateFixed, Undo2 } from 'lucide-react'
import { workspaceResourceUrl } from '../../api/base'
import { cssVars } from '../../lib/cssVars'
import Brand from '../../shared/ui/Brand'
import { FilenameText } from '../../shared/ui/FilenameText'
import BootShell, { BootError } from '../../shared/ui/BootShell'
import { useDelayedVisibility } from '../../shared/hooks/useDelayedVisibility'
import { BOOT_LOADING_COPY_DELAY_MS } from '../../shared/ui/lazySurface'
import { RankingCard, RankingDragPreview } from './RankingCard'
import RankingFullscreen from './RankingFullscreen'
import { RankingConflictDialog } from './RankingConflictDialog'
import { RankingSaveStatus } from './RankingSaveStatus'
import { useUnrankedPanelSizing } from './hooks/useUnrankedPanelSizing'
import { useRankingCards, useRankingViewport } from './hooks/useRankingCards'
import { rankingDragAccessibility, useRankingDrag } from './hooks/useRankingDrag'
import { revealRankOnFocus, useRankingKeyboard } from './hooks/useRankingKeyboard'
import { useRankingSession } from './hooks/useRankingSession'
import { rankContainerId, UNRANKED_CONTAINER_ID, type RankingContainerId } from './model/containers'
import { boardColumns } from './model/layout'
import { withImageLabels } from './imageLabels'
import type { RankingInstance } from './types'
import { pendingRankChanges, type InstanceSession } from './model/session'
import './ranking.css'

type ColumnProps = {
  rank?: number
  ids: string[]
  over: boolean
  canWrite: boolean
  canAssign: boolean
  selected: string | null
  assign: (index: number) => void
  render: (id: string, container: RankingContainerId) => JSX.Element | null
}

function RankingColumn({ rank, ids, over, selected, canWrite, canAssign, assign, render }: ColumnProps) {
  const container = rank == null ? UNRANKED_CONTAINER_ID : rankContainerId(rank)
  const { setNodeRef } = useDroppable({ id: container, data: { containerId: container }, disabled: !canWrite })
  const assigned = Boolean(selected && ids.includes(selected))
  const title = rank == null ? 'Unassigned images' : `Rank ${rank + 1}`
  const kind = rank == null ? 'unranked' : 'rank'

  return (
    <section
      ref={setNodeRef}
      aria-label={title}
      className={`ranking-column ranking-column-${kind}${over ? ' is-drag-over' : ''}`}
      data-ranking-container={container}
      data-empty={!ids.length}
    >
      {rank != null && (
        <button
          type="button"
          className="ranking-rank-button"
          onFocus={revealRankOnFocus}
          onClick={() => assign(rank)}
          disabled={!canAssign}
          aria-pressed={assigned}
          aria-keyshortcuts={canAssign && rank < 9 ? String(rank + 1) : undefined}
          aria-label={canWrite ? `Assign rank ${rank + 1}` : title}
          aria-description={ids.length > 1 ? `${ids.length} images share this rank` : undefined}
          title={canAssign ? `Assign selected image to rank ${rank + 1}` : title}
        >
          <span>{rank + 1}</span>
          {ids.length > 1 && <small>{ids.length} tied</small>}
        </button>
      )}
      <div className={`ranking-column-cards ranking-column-cards-${kind} scrollbar-thin`}>
        <SortableContext id={container} items={ids} strategy={rank == null ? rectSortingStrategy : verticalListSortingStrategy}>
          {ids.map((id) => render(id, container))}
        </SortableContext>
      </div>
    </section>
  )
}

type Session = ReturnType<typeof useRankingSession>
type WorkspaceProps = {
  instance: RankingInstance
  session: InstanceSession
  controller: Session
  cards: ReturnType<typeof useRankingCards>
  canWrite: boolean
}

function RankingWorkspace({ instance: source, session, controller, canWrite, cards }: WorkspaceProps) {
  const instance = useMemo(() => withImageLabels(source), [source])
  const {
    dataset, currentIndex, sessionsRef, selectCurrentImage, moveCurrentImageToRank,
    goPrev, goNext, canGoNext, canGoPrev, retrySave,
  } = controller
  const { board } = session
  const workspace = useRef<HTMLDivElement>(null)
  const { register, focusSelected } = cards
  const [fullscreen, setFullscreen] = useState(false)
  const [reviewing, setReviewing] = useState(false)
  const [failedCards, setFailedCards] = useState(() => new Set<string>())
  const [selectionReady, setSelectionReady] = useState(false)
  const images = useMemo(() => new Map(instance.images.map((item) => [item.image_id, item])), [instance])
  const selected = board.selectedImageId ? images.get(board.selectedImageId) : undefined
  const selectionFailed = selected && failedCards.has(selected.image_id)
  const unassigned = selected ? board.unranked.includes(selected.image_id) : false
  const undoImage = unassigned && session.beforeAdvance?.selectedImageId
    ? images.get(session.beforeAdvance.selectedImageId)
    : undefined
  const drag = useRankingDrag({ board, moveCurrentImageToRank, selectCurrentImage })
  const sizing = useUnrankedPanelSizing(workspace, instance.images.length, !drag.activeDragImageId)
  const viewport = useRankingViewport(workspace, board.selectedImageId, sizing)

  function getBoard() {
    return sessionsRef.current[instance.instance_id].board
  }

  function undo() {
    if (!controller.undoLastRank()) return false
    focusSelected()
    return true
  }

  function open(id: string) {
    selectCurrentImage(id)
    setFullscreen(true)
  }

  function retryCard(id: string) {
    if (!failedCards.has(id)) return
    setFailedCards((previous) => {
      const next = new Set(previous)
      next.delete(id)
      return next
    })
  }

  function assign(index: number | null) {
    const id = fullscreen ? selected?.image_id : getBoard().selectedImageId
    if (!canWrite || !id) return
    // Rapid keys can advance the board before React renders the next
    // selection. Check the decoded thumbnail for the actual target.
    if (!fullscreen && index !== null && !cards.thumbnail(id)) return
    moveCurrentImageToRank(id, index, { autoAdvance: !fullscreen })
    if (!fullscreen) focusSelected()
  }

  useRankingKeyboard({
    getBoard,
    blocked: fullscreen || reviewing || Boolean(drag.activeDragImageId) || sizing.resizing,
    assign,
    undo,
    open,
    select: (id) => {
      selectCurrentImage(id)
      focusSelected()
    },
    goNext,
    goPrev,
  })

  function renderCard(id: string, containerId: RankingContainerId) {
    const image = images.get(id)
    if (!image) return null
    return (
      <RankingCard
        key={id}
        image={image}
        failed={failedCards.has(id)}
        onFailure={() => setFailedCards((previous) => new Set(previous).add(id))}
        retry={() => retryCard(id)}
        containerId={containerId}
        selected={id === selected?.image_id}
        onSelectionReady={setSelectionReady}
        draggable={canWrite && !sizing.resizing}
        select={selectCurrentImage}
        open={open}
        register={register}
      />
    )
  }

  const overlayImage = drag.activeDragImageId ? images.get(drag.activeDragImageId) : null
  const count = dataset?.instances.length ?? 0
  const rankCount = board.rankColumns.length
  const complete = board.unranked.length === 0
  const completeLabel = drag.activeDragImageId ? 'Drop here to unassign' : 'All images ranked'
  const exportReady = controller.hasCompleted && !controller.unsaved
  const lastSet = currentIndex + 1 === count
  const saveNotice = session.saveStatus === 'saving' ? 'Saving ranks…'
    : session.saveStatus === 'conflict' ? 'Review your ranks to continue'
    : session.saveStatus === 'error' ? 'Retry saving to continue'
    : undefined
  const exportHint = canWrite ? 'Complete a set to export rankings' : 'No completed sets to export'
  const canAssign = canWrite && !!selected && selectionReady
  const columns = { selected: board.selectedImageId, canWrite, canAssign, assign, render: renderCard }
  return (
    <div className="ranking-root" data-complete={complete} data-dragging={Boolean(drag.activeDragImageId)} style={cssVars({
      '--rank-card-width': `${sizing.thumb}px`,
      '--rank-tray-columns': sizing.columns,
      '--rank-columns': boardColumns(sizing.size, rankCount, complete),
      '--rank-tray-height': `${sizing.height}px`,
      '--rank-splitter': `${sizing.splitterHeight}px`,
    })}>
      <header className="ranking-header">
        <Brand label="Ranking" />
        <h1 className="truncate" title={instance.instance_id}>{instance.instance_id}</h1>
        <RankingSaveStatus session={session} canWrite={canWrite} review={() => setReviewing(true)} retry={() => { retrySave(); focusSelected() }} />
        <a
          className={`btn ranking-export-button ${lastSet && complete && exportReady ? 'btn-primary' : 'btn-ghost'}`}
          role="link"
          aria-label="Export completed rankings"
          aria-disabled={!exportReady}
          title={exportReady ? 'Export completed rankings as JSON' : saveNotice ?? exportHint}
          download="rankings.json"
          href={exportReady ? workspaceResourceUrl('/rank/export?completed_only=true') : undefined}
        >
          <Download size={16} aria-hidden /><span>Export</span>
        </a>
        <nav className="ranking-nav" aria-label="Image sets">
          <button type="button" className="btn btn-ghost" aria-label="Previous set" aria-keyshortcuts="Q" onClick={goPrev} disabled={!canGoPrev} title={saveNotice ?? 'Previous set (Q)'}>
            <ChevronLeft size={18} aria-hidden />
          </button>
          <span aria-live="polite">Set {currentIndex + 1} of {count}</span>
          <button
            type="button"
            className={`btn ranking-button-primary ${canGoNext ? 'btn-primary' : 'btn-ghost'}`}
            aria-label="Next set"
            aria-keyshortcuts="E"
            onClick={goNext}
            disabled={!canGoNext}
            title={lastSet ? 'Last set' : saveNotice ?? (canWrite && !complete ? 'Rank all images to continue' : 'Next set (E)')}
          >
            <ChevronRight size={18} aria-hidden />
          </button>
        </nav>
      </header>
      <DndContext
        accessibility={rankingDragAccessibility}
        sensors={drag.sensors}
        collisionDetection={drag.targets}
        autoScroll={drag.autoScroll}
        onDragStart={drag.handleDragStart}
        onDragOver={drag.handleDragOver}
        onDragEnd={(event) => {
          drag.handleDragEnd(event)
          focusSelected()
        }}
        onDragCancel={() => {
          drag.clearDragState()
          focusSelected()
        }}
      >
        <main className="ranking-main" onBlur={viewport.restoreFocus}>
          <header className="ranking-tools">
            <h2>{complete ? completeLabel : <>Unassigned <span>{board.unranked.length}</span></>}</h2>
            {viewport.offscreen && selected ? (
              <button
                type="button"
                className="btn btn-ghost ranking-locate"
                title={`Show selected image ${selected.label}`}
                aria-label={`Show selected image ${selected.label}`}
                onClick={focusSelected}
              >
                <LocateFixed size={16} aria-hidden />
                <span className="truncate"><FilenameText name={selected.label} /></span>
              </button>
            ) : (
              <div className="ranking-instructions">
                {selectionFailed ? <span>Image unavailable</span> : canWrite && !complete && (
                  <span>Choose a rank<span className="rank-keys"> or press <kbd>{rankCount === 1 ? '1' : `1–${Math.min(9, rankCount)}`}</kbd></span></span>
                )}
                {!selectionFailed && <span className="rank-keys"><kbd>Enter</kbd> for fullscreen</span>}
              </div>
            )}
            <button
              type="button"
              className="btn btn-ghost ranking-open-selected"
              aria-label="Open selected image fullscreen"
              title="Open fullscreen (Enter)"
              disabled={!selected}
              onClick={() => selected && open(selected.image_id)}
            >
              <Expand size={17} aria-hidden />
            </button>
            {canWrite && (
              <button
                type="button"
                className="btn btn-ghost ranking-unassign"
                onClick={undoImage ? undo : () => assign(null)}
                disabled={!selected || (unassigned && !undoImage)}
                aria-label={undoImage ? 'Undo last rank' : 'Unassign image'}
                aria-description={undoImage?.label}
                aria-keyshortcuts={undoImage ? 'Control+Z Meta+Z' : undefined}
                title={undoImage ? `Undo rank for ${undoImage.label}` : 'Unassign selected image'}
              >
                {undoImage ? <Undo2 size={16} aria-hidden /> : <ArrowUpToLine size={16} aria-hidden />}
                <span>{undoImage ? 'Undo' : 'Unassign'}</span>
              </button>
            )}
            {!complete && (
              <label className="ranking-size">
                <span>Size</span>
                <input className="zoom-slider" type="range" {...sizing.slider} aria-label="Unassigned thumbnail size" />
              </label>
            )}
          </header>
          <div
            className={`ranking-workspace${sizing.resizing ? ' is-resizing' : ''}`}
            ref={workspace}
            onScrollCapture={fullscreen || drag.activeDragImageId ? undefined : viewport.checkVisibility}
          >
            <div ref={sizing.tray} className="ranking-unranked-tray" aria-hidden={complete}>
              <RankingColumn {...columns} ids={board.unranked} over={drag.dragOverContainerId === UNRANKED_CONTAINER_ID} />
            </div>
            <div className="ranking-unranked-resize-handle" {...sizing.separator} />
            <div className="ranking-ranks-board scrollbar-thin" role="group" aria-label="Ranks">
              {board.rankColumns.map((ids, rank) => (
                <RankingColumn key={rank} {...columns} rank={rank} ids={ids} over={drag.dragOverContainerId === rankContainerId(rank)} />
              ))}
            </div>
          </div>
          <span className="sr-only" role="status">
            {selected ? `Selected ${selected.label}. ` : ''}
            {selectionFailed && 'Image unavailable. '}
            {board.unranked.length} unassigned.
          </span>
        </main>
        <DragOverlay {...drag.overlay}>
          {overlayImage && <RankingDragPreview image={overlayImage} thumbnail={cards.thumbnail} over={drag.dragOverContainerId} />}
        </DragOverlay>
      </DndContext>
      {reviewing ? (
        <RankingConflictDialog
          instance={instance}
          session={session}
          close={() => setReviewing(false)}
          resolve={(useMine) => {
            setReviewing(false)
            controller.resolveConflict(useMine)
            if (!fullscreen) focusSelected()
          }}
        />
      ) : fullscreen && selected && (
        <RankingFullscreen
          review={() => setReviewing(true)}
          instance={instance}
          session={session}
          target={selected}
          canWrite={canWrite}
          retrySave={retrySave}
          onDecoded={retryCard}
          onSelect={selectCurrentImage}
          onAssign={assign}
          onClose={() => {
            setFullscreen(false)
            focusSelected()
          }}
        />
      )}
    </div>
  )
}

type RankingAppProps = {
  bootStartedAtMs?: number
  canWrite: boolean
  pendingEdits?: { current: () => unknown[] }
}

export default function RankingApp({ bootStartedAtMs, canWrite, pendingEdits }: RankingAppProps) {
  const controller = useRankingSession(canWrite)
  const cards = useRankingCards(controller)
  const { currentInstance, currentSession, sessionsRef, loading, loadError, retryLoad } = controller
  // A workspace change may arrive during a save, before the board repaints.
  useLayoutEffect(() => {
    if (!pendingEdits || !currentInstance) return
    pendingEdits.current = () => pendingRankChanges(currentInstance, sessionsRef.current[currentInstance.instance_id])
    return () => { pendingEdits.current = () => [] }
  }, [currentInstance, pendingEdits, sessionsRef])
  const showLoadingCopy = useDelayedVisibility(loading, BOOT_LOADING_COPY_DELAY_MS, bootStartedAtMs)
  if (loading) return <BootShell showLoadingCopy={showLoadingCopy} />
  if (!loadError && controller.dataset?.instances.length === 0) {
    return (
      <main className="boot-error ranking-empty">
        <h1>No image sets to rank</h1>
        <p>Add an image set to the dataset, then restart Lenslet.</p>
      </main>
    )
  }
  if (loadError || !currentInstance || !currentSession) {
    return <BootError message="Couldn’t load rankings" onRetry={retryLoad} />
  }
  return (
    <RankingWorkspace
      key={currentInstance.instance_id}
      instance={currentInstance}
      session={currentSession}
      controller={controller}
      cards={cards}
      canWrite={canWrite}
    />
  )
}
