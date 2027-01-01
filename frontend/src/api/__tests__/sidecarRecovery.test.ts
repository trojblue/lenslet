import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SidecarReceipts, type AcceptedAnnotation } from '../sidecarReceipts'
import { recoveryEntry, storeSidecarRecovery, takeSidecarRecovery } from '../sidecarRecovery'

describe('annotation recovery across a reload', () => {
  const original = { id: 'a', name: 'input' }
  const alternate = { id: 'b', name: 'output' }
  let raw: string | null
  beforeEach(() => {
    raw = null
    vi.stubGlobal('window', {
      sessionStorage: {
        getItem: () => raw,
        removeItem: () => { raw = null },
        setItem: (_key: string, value: string) => { raw = value },
      },
    })
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('keeps only edited fields and their original values, once per tab', () => {
    const baseline = { version: 48, notes: 'original', tags: ['private', 'blur'], star: 3 as const }
    const tags = { add: ['review'], remove: ['blur'] }
    storeSidecarRecovery('table', [{
      ...original,
      receipts: [],
      edits: [
        recoveryEntry('/one', { fields: { notes: '' }, baseline }),
        recoveryEntry('/two', { fields: { star: null }, baseline }),
        recoveryEntry('/three', { fields: { tags }, baseline }),
      ],
    }])
    expect(raw).not.toContain('private')
    expect(takeSidecarRecovery('table')[0].edits).toEqual([
      ['/one', { notes: '' }, { notes: 'original' }],
      ['/two', { star: null }, { star: 3 }],
      ['/three', { tags }, { tags: ['blur'] }],
    ])
    expect(raw).toBeNull()
  })

  it.each(['other', null])('retires every column in a different workspace or read-only session', owner => {
    const pending = { fields: { notes: 'accepted' }, before: { notes: '' }, version: 2, epoch: 'a', eventId: 3 }
    storeSidecarRecovery('table', [
      { ...original, edits: [recoveryEntry('/one', { fields: { notes: 'draft' } })], receipts: [] },
      { ...alternate, edits: [], receipts: [['/one', pending]] },
    ])
    expect(takeSidecarRecovery(owner)).toEqual([])
    expect(raw).toBeNull()
  })

  it('rejects ambiguous paths, malformed fields and stale revisions', () => {
    const note = ['/one', { notes: 0 }, { notes: 1 }]
    for (const entry of [
      note, ['/other', { tags: { add: ['ok'] } }, { tags: [] }],
      ['/other', { notes: 0 }, { version: 42 }], ['/other', { notes: 1 }, { star: 2 }],
      ['/other', { notes: 2 }, { notes: 0 }], ['/other', { notes: '0' }, { notes: 0 }],
    ]) {
      raw = JSON.stringify({ workspace: 'a', texts: ['draft', 'before'], columns: [{ ...original, edits: [note, entry], receipts: [] }] })
      expect(takeSidecarRecovery('a')).toEqual([])
      expect(raw).toBeNull()
    }
  })

  it('rejects duplicate column owners even with distinct paths', () => {
    const entries = ['/one', '/two'].map(path => ({
      ...original, edits: [[path, { notes: 0 }, { notes: 1 }]], receipts: [],
    }))
    raw = JSON.stringify({ workspace: 'a', texts: ['draft', 'before'], columns: entries })
    expect(takeSidecarRecovery('a')).toEqual([])
  })

  it('shares the same note across a full page without merging previous captions or receipts', () => {
    const notes = 'Clouds over the harbour\n'.repeat(60)
    const edits = Array.from({ length: 1000 }, (_, index) => recoveryEntry(`/image_${index}.jpg`, {
      fields: { notes }, baseline: { notes: `Caption ${index}` },
    }))
    const receipt = { fields: { notes }, before: { notes: '' }, version: 2, epoch: 'a', eventId: 3 }
    expect(storeSidecarRecovery('a', [
      { ...original, edits, receipts: [] },
      { ...alternate, edits: [], receipts: [['/other', receipt]] },
    ])).toBe(true)
    expect(raw!.length).toBeLessThan(100_000)
    const [first, second] = takeSidecarRecovery('a')
    expect(first.edits).toEqual(edits)
    expect(second.receipts).toEqual([['/other', receipt]])
    expect(takeSidecarRecovery('a')).toEqual([])
  })

  it('keeps both saves of a bulk note when only one proposal per photo can be exported', () => {
    const first = 'a'.repeat(10_000)
    const last = 'b'.repeat(10_000)
    const pending = new SidecarReceipts()
    for (let i = 0; i < 300; i++) {
      pending.remember(`/${i}`, {
        fields: { notes: first }, before: { notes: '' }, version: 2, epoch: 'a', eventId: i + 1,
      })
      pending.remember(`/${i}`, {
        fields: { notes: last }, before: { notes: first }, version: 3, epoch: 'a', eventId: i + 301,
      })
    }
    expect(storeSidecarRecovery('a', [{ ...original, edits: [], receipts: pending.unconfirmed() }])).toBe(true)
    expect(raw!.length).toBeLessThan(100_000)
    const [restored] = takeSidecarRecovery('a')
    expect(restored.receipts).toHaveLength(600)
    const pair = restored.receipts.filter(([path]) => path === '/299').map(([, receipt]) => receipt)
    expect(pair).toMatchObject([{ fields: { notes: first } }, { fields: { notes: last }, before: { notes: first } }])
  })

  it('keeps both accepted revisions across a bulk edit within the tab budget', () => {
    const epoch = '0'.repeat(32)
    const receipts = Array.from({ length: 8_000 }, (_, i): [string, AcceptedAnnotation] => [
      `/batch_20260715/source/frame-${i % 4_000}.jpg`,
      {
        fields: { notes: i < 4_000 ? 'First' : 'Last' },
        before: { notes: i < 4_000 ? '' : 'First' },
        version: i < 4_000 ? 2 : 3, epoch, eventId: i + 1,
      },
    ])
    expect(storeSidecarRecovery('a', [{ ...original, edits: [], receipts }])).toBe(true)
    const [restored] = takeSidecarRecovery('a')
    expect(restored.receipts).toHaveLength(receipts.length)
    for (const i of [0, 3999, 4000, 7999]) expect(restored.receipts[i]).toEqual(receipts[i])
  })

  it('charges the same path separately in each column and preserves drafts if receipts overflow', () => {
    const notes = 'x'.repeat(400_000)
    const edits = Array.from({ length: 10 }, (_, i) => recoveryEntry(`/${i}`, { fields: { notes: 'Draft' } }))
    const receipts = Array.from({ length: 11 }, (_, i): [string, AcceptedAnnotation] => [
      `/${i}`, { fields: { notes }, before: { notes: '' }, version: 2, epoch: 'a', eventId: i + 1 },
    ])
    const stage = (count: number) => storeSidecarRecovery('a', [
      { ...original, edits, receipts: receipts.slice(0, 10) },
      { ...alternate, edits: [], receipts: receipts.slice(0, count) },
    ])
    expect(stage(10)).toBe(true)
    const saved = JSON.parse(raw!)
    expect(takeSidecarRecovery('a')).toHaveLength(2)
    saved.columns[1].receipts.push(['/extra', ...saved.columns[1].receipts[0].slice(1)])
    raw = JSON.stringify(saved)
    expect(takeSidecarRecovery('a')).toEqual([])
    expect(stage(11)).toBe(true)
    expect(takeSidecarRecovery('a')).toEqual([{ ...original, edits, receipts: [] }])
  })

  it('bounds expanded notes and drops oversized receipts without keeping their text', () => {
    const draft = recoveryEntry('/one', { fields: { notes: 'Draft' } })
    const fields = { notes: 'private'.repeat(145_000) }
    const receipt = { fields, before: { notes: '' }, version: 2, epoch: 'a', eventId: 3 }
    storeSidecarRecovery('a', [{ ...original, edits: [draft], receipts: [['/two', receipt]] }])
    expect(raw).not.toContain('private')
    expect(takeSidecarRecovery('a')).toEqual([{ ...original, edits: [draft], receipts: [] }])

    const notes = 'x'.repeat(400_000)
    const edits = Array.from({ length: 21 }, (_, index) => recoveryEntry(`/${index}`, { fields: { notes } }))
    expect(storeSidecarRecovery('a', [{ ...original, edits, receipts: [] }])).toBe(false)
    const rows = edits.map(([path]) => [path, { notes: 0 }, { notes: 1 }])
    raw = JSON.stringify({ workspace: 'a', texts: [notes, ''], columns: [{ ...original, edits: rows, receipts: [] }] })
    expect(takeSidecarRecovery('a')).toEqual([])
  })

  it('never recovers a partial batch or fails a navigation when storage is blocked', () => {
    const draft = { ...original, edits: [recoveryEntry('/one', { fields: { notes: 'draft' } })], receipts: [] }
    storeSidecarRecovery('a', [
      draft,
      { ...alternate, edits: [recoveryEntry('/two', { fields: { notes: 'x'.repeat(1_000_000) } })], receipts: [] },
    ])
    expect(raw).toBeNull()
    vi.stubGlobal('window', { get sessionStorage() { throw new Error('disabled') } })
    storeSidecarRecovery('a', [draft])
    expect(takeSidecarRecovery('a')).toEqual([])
  })
})
