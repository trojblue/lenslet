import { X } from 'lucide-react'
import { useModalDialog } from '../../shared/hooks/useModalDialog'
import { buildSession, type InstanceSession } from './model/session'
import type { LabeledInstance } from './imageLabels'

type Props = {
  instance: LabeledInstance
  session: InstanceSession
  close: () => void
  resolve: (useMine: boolean) => void
}

export function RankingConflictDialog({ instance, session, close, resolve }: Props) {
  const dialog = useModalDialog()
  const saved = buildSession(instance, session.conflict).board
  const names = new Map(instance.images.map((image) => [image.image_id, image.label]))
  const labels = (ids: string[]) => ids.length
    ? ids.map((id) => <div key={id}>{names.get(id)}</div>)
    : '—'
  return (
    <dialog
      ref={dialog}
      aria-labelledby="rank-conflict-title"
      className="ui-dialog ranking-conflict"
      onClose={(event) => { if (!event.currentTarget.open) close() }}
    >
      <header>
        <h2 id="rank-conflict-title">Ranks changed elsewhere</h2>
        <button type="button" data-initial-focus className="btn btn-icon btn-ghost" aria-label="Close" onClick={close}>
          <X size={18} aria-hidden />
        </button>
      </header>
      <p>Choose which version to keep for this set.</p>
      <div className="ranking-conflict-rows">
        <table>
          <thead>
            <tr><th scope="col">Rank</th><th scope="col">Saved</th><th scope="col">Yours</th></tr>
          </thead>
          <tbody>
            {session.board.rankColumns.map((ids, i) => {
              const previous = saved.rankColumns[i]
              if (!ids.length && !previous.length) return null
              return (
                <tr key={i}>
                  <th scope="row">{i + 1}</th>
                  <td>{labels(previous)}</td>
                  <td>{labels(ids)}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <footer>
        <button className="btn" type="button" onClick={() => resolve(false)}>Use saved ranks</button>
        <button className="btn btn-primary" type="button" onClick={() => resolve(true)}>Save my ranks</button>
      </footer>
    </dialog>
  )
}
