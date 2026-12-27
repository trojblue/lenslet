import { Check, ChevronDown, Copy } from 'lucide-react'
import type { LaunchSessionPayload, TableLaunchStatusPayload, TableSourceColumnOption } from '../../lib/types'
import { ClipboardFallback, useClipboardCopy } from './toolbar/clipboard'

function CopyCommand({ command }: { command: string }) {
  const { copy, copying, state } = useClipboardCopy()
  const copied = state?.status === 'copied'
  const Icon = copied ? Check : Copy

  return (
    <>
      <button type="button" className="btn btn-sm" onClick={() => copy(command)} aria-disabled={copying} aria-busy={copying}>
        <Icon size={15} aria-hidden />
        <span aria-live="polite">{copying ? 'Copying…' : copied ? 'Copied' : 'Copy command'}</span>
      </button>
      {state?.status === 'failed' && <ClipboardFallback label="Launch command" text={command} />}
    </>
  )
}

export function formatSourceRefresh(status: TableLaunchStatusPayload): string | null {
  const source = status.source_refresh
  if (!source) return null
  switch (source.state) {
    case 'current':
      return 'Up to date'
    case 'refreshing':
      return 'Refreshing…'
    case 'stale':
      return source.message || 'The source has changed.'
    case 'restart-required':
      return source.message || 'Restart Lenslet to load changes to the source.'
  }
}

const MEDIA_LABELS = {
  local_streaming: 'Local files',
  backend_proxy_required: 'Via Lenslet',
  browser_direct_allowed: 'Direct',
  browser_direct_preferred_with_proxy_fallback: 'Direct with Lenslet as a fallback',
  unsupported: 'Unsupported',
}

function cacheLocation(value: string): string {
  if (value === 'none') return 'Off'
  if (value === 'source') return 'Source table'
  if (value === 'workspace') return 'Workspace'
  return value
}

function TableDetails({ status }: { status: TableLaunchStatusPayload }) {
  const { dimension_coverage: coverage, original_media_policy: policy } = status
  const refresh = formatSourceRefresh(status)
  const origin = policy.redacted_origin
  const count = (value: number) => value.toLocaleString()
  return (
    <dl>
      <dt>Table rows</dt><dd>{count(status.source_table_rows)}</dd>
      {status.skipped_rows.total > 0 && (
        <><dt>Skipped rows</dt><dd>{count(status.skipped_rows.total)}</dd></>
      )}
      <dt>Known sizes</dt><dd>{count(coverage.known)} of {count(coverage.total)}</dd>
      <dt>Size cache</dt><dd>{cacheLocation(status.dimension_cache_policy)}</dd>
      {status.dimension_write_policy !== status.dimension_cache_policy && (
        <><dt>Save sizes to</dt><dd>{cacheLocation(status.dimension_write_policy)}</dd></>
      )}
      <dt>Original images</dt><dd>{MEDIA_LABELS[policy.mode]}</dd>
      {origin && !origin.startsWith('[') && <><dt>Origin</dt><dd>{origin}</dd></>}
      {refresh && <><dt>Source status</dt><dd>{refresh}</dd></>}
    </dl>
  )
}

type Props = {
  launchSession?: LaunchSessionPayload | null
  status?: TableLaunchStatusPayload | null
  column?: TableSourceColumnOption | null
}

export default function SettingsSource({ launchSession, status, column }: Props) {
  if (!launchSession && !status) return null
  const copyCommand = launchSession?.copy_command?.trim()
  const table = launchSession?.kind !== 'local_folder' ? status : null
  return (
    <details className="settings-source">
      <summary>Source details<ChevronDown size={16} aria-hidden /></summary>
      <div className="settings-source-info">
        {launchSession && (
          <>
            <span>{launchSession.loaded_from_label}</span>
            <strong>{launchSession.target_label}</strong>
            {launchSession.detail_label && <span>{launchSession.detail_label}</span>}
            {copyCommand && <CopyCommand key={copyCommand} command={copyCommand} />}
          </>
        )}
        {table && <TableDetails status={table} />}
        {column && column.sample_usable < column.sample_total && (
          <span>{column.sample_usable} of {column.sample_total} sampled rows contain images.</span>
        )}
        {table?.warnings.map((warning) => (
          <span key={warning}>{warning.replace(/^\[lenslet\]\s*/i, '')}</span>
        ))}
      </div>
    </details>
  )
}
