import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseBootHealth, requestBootHealth } from '../bootHealth'

describe('boot health source parsing', () => {
  it('parses mode and workspace id from health payload', () => {
    expect(parseBootHealth({ ok: true, mode: 'table', workspace_id: 'abc123' })).toEqual({
      health: { ok: true, mode: 'table', workspace_id: 'abc123' },
      mode: 'browse',
      healthMode: 'table',
      workspaceId: 'abc123',
    })
  })

  it('requires a workspace identity before starting any gallery requests', () => {
    expect(() => parseBootHealth({ ok: true, mode: 'dataset' })).toThrow()
    expect(() => parseBootHealth({ ok: true, mode: 'ranking', workspace_id: '  ' })).toThrow()
  })

  it('accepts generic storage mode from storage-backed browse apps', () => {
    expect(parseBootHealth({ ok: true, mode: 'storage', workspace_id: 'storage-workspace' })).toEqual({
      health: { ok: true, mode: 'storage', workspace_id: 'storage-workspace' },
      mode: 'browse',
      healthMode: 'storage',
      workspaceId: 'storage-workspace',
    })
  })

  it('normalizes ranking mode from health payload', () => {
    expect(parseBootHealth({ ok: true, mode: 'ranking', workspace_id: 'workspace-a' })).toEqual({
      health: { ok: true, mode: 'ranking', workspace_id: 'workspace-a' },
      mode: 'ranking',
      healthMode: 'ranking',
      workspaceId: 'workspace-a',
    })
  })
})

describe('workspace startup', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { location: new URL('http://localhost'), setTimeout, clearTimeout })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('recovers an unavailable ranking session without starting a gallery', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ ok: true, mode: 'ranking', can_write: true, workspace_id: 'test' }))
    vi.stubGlobal('fetch', fetch)
    const state = await requestBootHealth(new AbortController().signal)
    expect(state.mode).toBe('ranking')
    expect(state.health.can_write).toBe(true)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('stops on invalid or forbidden responses', async () => {
    expect(() => parseBootHealth({ ok: false })).toThrow()
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 403 }))
    vi.stubGlobal('fetch', fetch)
    await expect(requestBootHealth(new AbortController().signal)).rejects.toMatchObject({ status: 403 })
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})
