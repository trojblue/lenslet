type BootShellProps = {
  showLoadingCopy: boolean
}

export default function BootShell({ showLoadingCopy }: BootShellProps) {
  return (
    <div
      className="boot-loading"
      data-boot-shell
      data-loading-copy-visible={showLoadingCopy ? 'true' : 'false'}
      aria-busy="true"
    >
      <span aria-live="polite">{showLoadingCopy ? 'Loading Lenslet...' : '\u00a0'}</span>
    </div>
  )
}

export function BootError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <main className="boot-error">
      <h1 role="alert">{message}</h1>
      <button type="button" className="btn btn-primary" onClick={onRetry}>Retry</button>
    </main>
  )
}
