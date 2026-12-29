import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useItemDetail, useSidecar } from '../../api/items'
import type { BrowseItemPayload } from '../../lib/types'
import { metadataQuery } from './hooks/metadataRequestGuards'

// Use the same observers as the visible Inspector. Peer changes and
// cancellation must apply to a prepared photo exactly as to a selected one.
export function NeighborDetails({ scope, path, next, metadata }: {
  scope: string
  path: string | null
  next?: BrowseItemPayload
  metadata: boolean
}) {
  // When Next is pressed, keep the existing reads until the new Inspector
  // has subscribed. A jump elsewhere releases the old target immediately.
  const [previous, setPrevious] = useState(next)
  const item = next ?? (previous?.path === path ? previous : undefined)
  if (previous !== item) setPrevious(item)
  const key = item?.path ?? ''
  useSidecar(key, !!item, scope, item)
  useItemDetail(key, !!item, scope)
  useQuery(metadataQuery(scope, key, metadata))
  return null
}
