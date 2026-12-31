// packages/core/test/versionedSync/conflictStore.test.ts
// Task 15：v2 冲突账本本地镜像持久化（明文/seal 往返、逐条校验、容错回落、上限裁剪、确定性排序）
// + 裁决后并发远端更新生成新冲突 id 的核心回归。
import { describe, expect, it } from 'vitest'
import { createMemoryStorage } from '../../src/storage/memory'
import type { StorageAdapter } from '../../src/storage/adapter'
import type { Seal } from '../../src/cloud/syncState'
import {
  VERSIONED_CONFLICTS_KEY,
  VERSIONED_CONFLICTS_RESOLVED_MAX,
  loadVersionedConflictEntries,
  normalizeVersionedConflictEntries,
  saveVersionedConflictEntries,
  type VersionedConflictEntry,
} from '../../src/sync/versioned/conflictStore'
import { resolveConflict } from '../../src/sync/versioned/conflictResolution'
import { mergeState } from '../../src/sync/versioned/mergeState'
import { makeConflictIdSync, normalizeSnapshot, snapshotFromVault } from '../../src/sync/versioned/stamps'
import type { ConflictRecord } from '../../src/sync/versioned/types'
import { clone, entry, st, vault } from './helpers/task3Fixtures'

const record = (id: string, over: Partial<ConflictRecord> = {}): ConflictRecord => ({
  id,
  kind: 'entry',
  targetId: 'e1',
  field: 'label',
  base: 'base',
  sides: [
    { value: 'A', stamp: st(2, 'dev-a') },
    { value: 'B', stamp: st(3, 'dev-b') },
  ],
  winner: 1,
  resolved: false,
  resolvedStamp: null,
  ...over,
})

const ent = (sourceId: string, id: string, over: Partial<ConflictRecord> = {}): VersionedConflictEntry => ({
  sourceId,
  record: record(id, over),
})

const seal: Seal = {
  seal: async (p) => 'ENC[' + Buffer.from(p, 'utf8').toString('base64') + ']',
  unseal: async (s) => Buffer.from(s.slice(4, -1), 'base64').toString('utf8'),
}

describe('versioned conflictStore：往返与 seal', () => {
  it('无 seal：明文往返，保留 sourceId；键缺失 → []；落盘键名为 versionedMergeConflicts', async () => {
    const a = createMemoryStorage()
    expect(VERSIONED_CONFLICTS_KEY).toBe('versionedMergeConflicts')
    expect(await loadVersionedConflictEntries(a)).toEqual([])
    const input = [ent('s2', 'c2'), ent('s1', 'c1')]
    await saveVersionedConflictEntries(a, input)
    const raw = (await a.get(VERSIONED_CONFLICTS_KEY))!
    expect(raw).toContain('"sourceId":"s1"')
    expect(JSON.parse(raw)).toEqual(normalizeVersionedConflictEntries(input))
    // 确定性排序：按 sourceId → record.id
    expect((JSON.parse(raw) as VersionedConflictEntry[]).map((e) => [e.sourceId, e.record.id])).toEqual([
      ['s1', 'c1'],
      ['s2', 'c2'],
    ])
    const loaded = await loadVersionedConflictEntries(a)
    expect(loaded).toEqual(normalizeVersionedConflictEntries(input))
    expect(loaded[0]!.sourceId).toBe('s1')
  })

  it('有 seal：落盘为密文（不含明文子串与 sourceId），读回一致', async () => {
    const a = createMemoryStorage()
    const secret = ent('secret-source', 'c-secret', {
      sides: [
        { value: 'SECRET-SIDE-A', stamp: st(2, 'dev-a') },
        { value: 'SECRET-SIDE-B', stamp: st(3, 'dev-b') },
      ],
    })
    await saveVersionedConflictEntries(a, [secret], seal)
    const raw = (await a.get(VERSIONED_CONFLICTS_KEY))!
    expect(raw.startsWith('ENC[')).toBe(true)
    expect(raw).not.toContain('secret-source')
    expect(raw).not.toContain('SECRET-SIDE-A')
    const loaded = await loadVersionedConflictEntries(a, seal)
    expect(loaded).toHaveLength(1)
    expect(loaded[0]!.sourceId).toBe('secret-source')
    expect(loaded[0]!.record.sides[0]!.value).toBe('SECRET-SIDE-A')
  })

  it('unseal 失败（换 DEK/密文损坏）→ 回落空数组不抛错', async () => {
    const a = createMemoryStorage()
    await a.set(VERSIONED_CONFLICTS_KEY, 'ENC[bad]')
    const failing: Seal = {
      seal: async () => '',
      unseal: async () => {
        throw new Error('no')
      },
    }
    expect(await loadVersionedConflictEntries(a, failing)).toEqual([])
  })

  it('坏 JSON / 非数组 → 空数组', async () => {
    const a = createMemoryStorage()
    await a.set(VERSIONED_CONFLICTS_KEY, '{not json')
    expect(await loadVersionedConflictEntries(a)).toEqual([])
    await a.set(VERSIONED_CONFLICTS_KEY, '{"sourceId":"s1"}')
    expect(await loadVersionedConflictEntries(a)).toEqual([])
  })

  it('adapter.get 抛错（存储层故障）→ 空数组不抛，不阻断同步', async () => {
    const broken: StorageAdapter = {
      get: async () => {
        throw new Error('storage broken')
      },
      set: async () => {},
      delete: async () => {},
    }
    expect(await loadVersionedConflictEntries(broken)).toEqual([])
  })
})

describe('versioned conflictStore：逐条校验（坏记录隔离）', () => {
  const valid = ent('s1', 'ok')
  const withSide = (fn: (side: Record<string, unknown>) => void): ConflictRecord => {
    const rec = clone(record('bad')) as unknown as Record<string, unknown>
    fn((rec.sides as Record<string, unknown>[])[0]!)
    return rec as unknown as ConflictRecord
  }
  const recWith = (fn: (rec: Record<string, unknown>) => void): unknown => {
    const rec = clone(record('bad')) as unknown as Record<string, unknown>
    fn(rec)
    return rec
  }
  const entryOf = (sourceId: unknown, rec: unknown): unknown => ({ sourceId, record: rec })

  const badEntries: unknown[] = [
    null,
    'string',
    [],
    {},
    entryOf('', record('bad')),
    entryOf(123, record('bad')),
    entryOf('s1', null),
    entryOf('s1', []),
    entryOf('s1', recWith((r) => delete r.id)),
    entryOf('s1', recWith((r) => { r.kind = 'other' })),
    entryOf('s1', recWith((r) => { r.targetId = '' })),
    entryOf('s1', recWith((r) => { r.field = 1 })),
    entryOf('s1', recWith((r) => delete r.base)),
    entryOf('s1', recWith((r) => { r.sides = {} })),
    entryOf('s1', recWith((r) => { r.sides = [(r.sides as unknown[])[0]] })),
    entryOf('s1', recWith((r) => { r.sides = [null, (r.sides as unknown[])[1]] })),
    entryOf('s1', recWith((r) => { r.sides = null })),
    entryOf('s1', withSide((s) => delete s.value)),
    entryOf('s1', withSide((s) => { s.stamp = null })),
    entryOf('s1', withSide((s) => { s.stamp = [] })),
    entryOf('s1', withSide((s) => { s.stamp = { logicalTime: 1.5, deviceId: 'a' } })),
    entryOf('s1', withSide((s) => { s.stamp = { logicalTime: -1, deviceId: 'a' } })),
    entryOf('s1', withSide((s) => { s.stamp = { logicalTime: '1', deviceId: 'a' } })),
    entryOf('s1', withSide((s) => { s.stamp = { logicalTime: 1, deviceId: 2 } })),
    entryOf('s1', recWith((r) => {
      ;(r.sides as unknown[])[1] = { stamp: { logicalTime: 1, deviceId: 'b' } }
    })),
    entryOf('s1', recWith((r) => { r.winner = 2 })),
    entryOf('s1', recWith((r) => { r.resolved = 'yes' })),
    entryOf('s1', recWith((r) => { r.resolvedStamp = { logicalTime: 1 } })),
  ]

  it('形态不符元素逐条丢弃，合法记录保留', async () => {
    const a = createMemoryStorage()
    await a.set(VERSIONED_CONFLICTS_KEY, JSON.stringify([...badEntries, valid]))
    const list = await loadVersionedConflictEntries(a)
    expect(list).toEqual([valid])
  })

  it('合法变体：tag 记录 / 已裁决 resolvedStamp 合法 / sides 含 null 值', async () => {
    const a = createMemoryStorage()
    const tagRec = ent('s1', 'tag-ok', {
      kind: 'tag',
      targetId: 't1',
      field: 'name',
      base: null,
      sides: [
        { value: null, stamp: st(1, 'dev-a') },
        { value: 'Work', stamp: st(2, 'dev-b') },
      ],
      resolved: true,
      resolvedStamp: st(4, 'dev-a'),
    })
    await a.set(VERSIONED_CONFLICTS_KEY, JSON.stringify([tagRec]))
    expect(await loadVersionedConflictEntries(a)).toEqual([tagRec])
  })
})

describe('versioned conflictStore：去重 / 上限 / 确定性', () => {
  it('同 sourceId+record.id 去重（后者覆盖），不修改入参', () => {
    const first = ent('s1', 'c1', { winner: 0 })
    const second = ent('s1', 'c1', { winner: 1 })
    const input = [first, second]
    const out = normalizeVersionedConflictEntries(input)
    expect(out).toHaveLength(1)
    expect(out[0]!.record.winner).toBe(1)
    expect(input).toHaveLength(2)
    // 不同 sourceId 同 id 不互相去重
    expect(normalizeVersionedConflictEntries([ent('s1', 'c1'), ent('s2', 'c1')])).toHaveLength(2)
  })

  it('未裁决全量保留；已裁决仅保留最新 100 条（按 resolvedStamp，最旧被裁）', () => {
    const resolved = Array.from({ length: VERSIONED_CONFLICTS_RESOLVED_MAX + 5 }, (_, i) =>
      ent('s1', `r${String(i).padStart(3, '0')}`, { resolved: true, resolvedStamp: st(i + 1, 'dev-a') }),
    )
    const unresolved = ent('s1', 'open', { resolved: false })
    const out = normalizeVersionedConflictEntries([...resolved, unresolved])
    expect(out).toHaveLength(VERSIONED_CONFLICTS_RESOLVED_MAX + 1)
    const ids = out.map((e) => e.record.id)
    expect(ids).toContain('open')
    expect(ids).not.toContain('r000')
    expect(ids).not.toContain('r004')
    expect(ids).toContain('r005')
    expect(ids).toContain('r104')
    // 确定性排序：未裁决不丢弃（'open' 按 id 排序位于 'r005' 之前），已裁决保留 r005..r104
    expect(ids).toEqual(['open', ...Array.from({ length: VERSIONED_CONFLICTS_RESOLVED_MAX }, (_, i) => `r${String(i + 5).padStart(3, '0')}`)])
  })

  it('resolvedStamp 缺失（null）按零戳参与排序；同戳按 entry 排序；未超限不裁剪', () => {
    const a = ent('s1', 'b', { resolved: true, resolvedStamp: null })
    const b = ent('s1', 'a', { resolved: true, resolvedStamp: st(0, '') })
    const c = ent('s2', 'a', { resolved: true, resolvedStamp: st(0, '') })
    const out = normalizeVersionedConflictEntries([a, b, c])
    expect(out.map((e) => `${e.sourceId}:${e.record.id}`)).toEqual(['s1:a', 's1:b', 's2:a'])
  })

  it('同集合不同输入顺序落盘一致（确定性）', async () => {
    const list = [
      ent('s2', 'c2'),
      ent('s1', 'c1', { resolved: true, resolvedStamp: st(9, 'dev-a') }),
      ent('s1', 'a1'),
    ]
    const a = createMemoryStorage()
    const b = createMemoryStorage()
    await saveVersionedConflictEntries(a, list)
    await saveVersionedConflictEntries(b, [...list].reverse())
    expect(await a.get(VERSIONED_CONFLICTS_KEY)).toBe(await b.get(VERSIONED_CONFLICTS_KEY))
  })
})

describe('裁决后并发远端更新生成新冲突 id（核心回归）', () => {
  it('本地裁决落新戳后，远端以新戳再改同字段 → mergeState 产出不同 id 的新冲突', () => {
    const base = snapshotFromVault(vault([entry({ label: 'base' })], [], 1000), st(1, 'dev-a'))
    const aSnap = clone(base)
    aSnap.vault.entries[0]!.label = 'from-a'
    aSnap.stamps.entries['e1']!.fields.label = st(2, 'dev-a')
    const bSnap = clone(base)
    bSnap.vault.entries[0]!.label = 'from-b'
    bSnap.stamps.entries['e1']!.fields.label = st(2, 'dev-b')

    const m1 = mergeState(base, aSnap, bSnap)
    expect(m1.createdConflicts).toHaveLength(1)
    const first = m1.createdConflicts[0]!
    expect(first.id).toBe(makeConflictIdSync('entry', 'e1', 'label', [st(2, 'dev-a'), st(2, 'dev-b')]))
    expect(first.resolved).toBe(false)

    // 本地裁决：采用 a 侧（from-a），新戳 logicalTime=3
    const resolved = resolveConflict(
      aSnap.vault,
      { tombstones: [], conflicts: m1.createdConflicts, stamps: aSnap.stamps },
      first.id,
      0,
      st(3, 'dev-a'),
      5000,
    )
    const localResolved = normalizeSnapshot(
      {
        vault: resolved.vault,
        tombstones: resolved.meta.tombstones,
        conflicts: resolved.meta.conflicts,
        stamps: resolved.meta.stamps,
      },
      st(3, 'dev-a'),
    )
    // 远端在裁决后继续改同字段（新戳 logicalTime=3, dev-b）→ 与本地裁决戳构成新冲突
    const cSnap = clone(bSnap)
    cSnap.vault.entries[0]!.label = 'from-b-again'
    cSnap.stamps.entries['e1']!.fields.label = st(3, 'dev-b')
    const m2 = mergeState(base, localResolved, cSnap)
    expect(m2.createdConflicts).toHaveLength(1)
    const second = m2.createdConflicts[0]!
    expect(second.id).not.toBe(first.id)
    expect(second.id).toBe(makeConflictIdSync('entry', 'e1', 'label', [st(3, 'dev-a'), st(3, 'dev-b')]))
    expect(second.sides.map((s) => s.value)).toEqual(['from-a', 'from-b-again'])
    // 旧冲突保持已裁决记录（新冲突独立记录）
    expect(m2.snapshot.conflicts.find((c) => c.id === first.id)?.resolved).toBe(true)
  })
})
