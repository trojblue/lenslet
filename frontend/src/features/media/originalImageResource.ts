import type { BrowseItemPayload, OriginalMediaPolicy } from '../../lib/types'

export type DirectOriginalFailureRegistry = ReadonlySet<string> | ((path: string) => boolean)

function httpOriginalUrl(value: string | null | undefined): string | null {
  if (!value) return null
  try {
    const url = new URL(value)
    // HTMLImageElement.currentSrc serializes spaces, Unicode and default ports.
    // Use that same representation when checking the decoded resource.
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null
  } catch {
    return null
  }
}

export function originalMediaAllowsDirect(policy: OriginalMediaPolicy | null | undefined): boolean {
  return policy?.source_kind === 'http'
    && (
      policy.mode === 'browser_direct_allowed'
      || policy.mode === 'browser_direct_preferred_with_proxy_fallback'
    )
}

function hasDirectOriginalFailure(
  path: string,
  failedDirectOriginals?: DirectOriginalFailureRegistry,
): boolean {
  if (!failedDirectOriginals) return false
  if (typeof failedDirectOriginals === 'function') return failedDirectOriginals(path)
  return failedDirectOriginals.has(path)
}

export function directOriginalImageUrl(
  item: BrowseItemPayload | null | undefined,
  proxyHttpOriginals: boolean,
  failedDirectOriginals?: DirectOriginalFailureRegistry,
): string | null {
  if (proxyHttpOriginals || !item) return null
  if (hasDirectOriginalFailure(item.path, failedDirectOriginals)) return null
  if (!originalMediaAllowsDirect(item.original_media)) return null
  return httpOriginalUrl(item.url) ?? httpOriginalUrl(item.source)
}

export function originalMediaUnsupportedReason(
  item: BrowseItemPayload | null | undefined,
): string | null {
  if (item?.original_media?.mode !== 'unsupported') return null
  return item.original_media.warnings?.[0] || (item.original_media.source_kind === 'unknown'
    ? 'No source file is linked to this image.'
    : 'The original file is unavailable.')
}
