import { useEffect, useState } from 'react'
import { apiBase } from '../api/base'
import { bindWorkspace } from '../lib/workspace'
import { downloadBlob } from '../lib/download'
import { requestBootHealth } from './boot/bootHealth'
import { bindWorkspaceHistory, currentImageColumnId } from './routing/workspaceHistory'
import { loadWorkspaceThemePreset } from '../theme/storage'
import { applyThemePreset } from '../theme/runtime'
import BootShell, { BootError } from '../shared/ui/BootShell'
import { useDelayedVisibility } from '../shared/hooks/useDelayedVisibility'
import { useUnsavedChangesWarning } from '../shared/hooks/useUnsavedChangesWarning'
import { BOOT_LOADING_COPY_DELAY_MS } from '../shared/ui/lazySurface'

function WorkspaceChanged({ edits }: { edits: unknown[] }) {
  const [downloaded, setDownloaded] = useState(false)
  const pending = edits.length > 0 && !downloaded
  useUnsavedChangesWarning(pending)
  const open = () => {
    window.history.replaceState(null, '', window.location.pathname)
    window.location.reload()
  }
  const download = () => {
    const blob = new Blob([JSON.stringify(edits, null, 2)], { type: 'application/json' })
    downloadBlob(blob, 'lenslet-unsaved-edits.json')
    setDownloaded(true)
  }
  return (
    <main className="boot-error workspace-changed">
      <h1 role="alert">A different workspace is open</h1>
      {edits.length > 0 && <>
        <p>Leaving this page will discard unsaved edits.</p>
        <button type="button" className={pending ? 'btn btn-primary' : 'btn'} onClick={download}>
          Download unsaved edits
        </button>
      </>}
      <button type="button" className={pending ? 'btn' : 'btn btn-primary'} onClick={open}>Open new workspace</button>
    </main>
  )
}

async function loadWorkspace(
  signal: AbortSignal,
  startedAt: number,
  onChange: (view: JSX.Element) => void,
) {
  const { health, mode, workspaceId, healthMode } = await requestBootHealth(signal)
  if (signal.aborted) return null
  const pendingEdits: { current: () => unknown[] } = { current: () => [] }
  const unbindHistory = bindWorkspaceHistory(workspaceId, health.table_launch_status?.source_column_id)
  const unbind = bindWorkspace(workspaceId, apiBase() || window.location.origin, () => {
    // Blur queues a text draft locally, after outgoing requests are blocked.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    onChange(<WorkspaceChanged edits={pendingEdits.current()} />)
  }, currentImageColumnId, health.table_launch_status?.source_publication)
  signal.addEventListener('abort', () => {
    unbind()
    unbindHistory()
  }, { once: true })

  if (mode === 'ranking') {
    const { default: RankingApp } = await import('../features/ranking/RankingApp')
    return <RankingApp bootStartedAtMs={startedAt} canWrite={health.can_write === true} pendingEdits={pendingEdits} />
  }

  const theme = applyThemePreset(loadWorkspaceThemePreset(workspaceId, healthMode))
  const [{ default: AppShell }, { pendingSidecarChanges, bindSidecarRecovery }] = await Promise.all([
    import('./AppShell'),
    import('../api/items'),
  ])
  if (signal.aborted) return null
  bindSidecarRecovery(workspaceId, {
    id: currentImageColumnId(), name: health.table_launch_status?.source_column ?? null,
  }, health.can_write === true, signal)
  pendingEdits.current = pendingSidecarChanges
  return <AppShell initialHealth={health} themeWorkspaceId={workspaceId} initialTheme={theme} />
}

export default function AppModeRouter() {
  const [startedAt] = useState(Date.now)
  const [workspace, setWorkspace] = useState<JSX.Element | 'failed' | null>(null)
  const showLoadingCopy = useDelayedVisibility(!workspace, BOOT_LOADING_COPY_DELAY_MS, startedAt)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void loadWorkspace(signal, startedAt, setWorkspace).then(
      (view) => { if (!signal.aborted) setWorkspace(view) },
      () => { if (!signal.aborted) setWorkspace('failed') },
    )
    return () => controller.abort()
  }, [startedAt])

  if (workspace === 'failed') {
    return <BootError message="Couldn’t open Lenslet" onRetry={() => window.location.reload()} />
  }
  return workspace ?? <BootShell showLoadingCopy={showLoadingCopy} />
}
