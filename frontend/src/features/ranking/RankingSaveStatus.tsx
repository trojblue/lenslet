import { useMediaControlRef } from '../../shared/hooks/useImageGestures'
import type { InstanceSession } from './model/session'

type SaveStatusProps = {
  session: InstanceSession
  retry: () => void
  review: () => void
  canWrite: boolean
}

export function RankingSaveStatus({ session, retry, review, canWrite }: SaveStatusProps) {
  const retryRef = useMediaControlRef<HTMLButtonElement>()
  return (
    <div className="ranking-save-status" role="status">
      {!canWrite ? 'Read-only' : session.saveStatus === 'conflict' ? (
        <button type="button" className="ranking-save-error" onClick={review}>
          <span>Unsaved.</span> <u>Review</u>
        </button>
      ) : session.saveStatus === 'error' ? (
        <button ref={retryRef} type="button" className="ranking-save-error" title="Retry saving ranks" onClick={retry}>
          <span>Save failed.</span> <u>Retry</u>
        </button>
      ) : session.saveStatus === 'saving' ? 'Saving…' : session.saveStatus === 'saved' ? 'Saved' : null}
    </div>
  )
}
