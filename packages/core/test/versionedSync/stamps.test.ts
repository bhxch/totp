// packages/core/test/versionedSync/stamps.test.ts
// Task 1：stamp 全序、快照投影、元数据规范化、keys 校验
import { describe, expect, it } from 'vitest'
import type { OtpEntry, Vault } from '../../src/model'
import {
  ENTRY_SEMANTIC_FIELDS,
  type ConflictRecord,
  type EntryStampField,
  type Stamp,
  type SyncMetaState,
  type SyncSnapshot,
  type Tombstone,
} from '../../src/sync/versioned/types'
import {
  canonicalMeta,
  compareStamp,
  emptyMeta,
  maxStamp,
  normalizeSnapshot,
  snapshotFromVault,
  sortTombstones,
  stripVaultRev,
} from '../../src/sync/versioned/stamps'
import { REF_PREFIX, REV_PREFIX, refDeviceOf, refKey, revisionKey } from '../../src/sync/versioned/keys'

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v)
  }
  return value
}

const BASE_ENTRY: OtpEntry = {
  uuid: 'e1',
  type: 'totp',
  issuer: 'GitHub',
  label: 'alice',
  secret: 'JBSWY3DPEHPK3PXP',
  algorithm: 'SHA1',
  digits: 6,
  period: 30,
  tagIds: [],
  order: 0,
  createdAt: 100,
}

function makeEntry(overrides: Partial<OtpEntry> = {}): OtpEntry {
  return { ...BASE_ENTRY, ...overrides }
}

const FULL_ENTRY_FIELDS: EntryStampField[] = [...ENTRY_SEMANTIC_FIELDS, 'order', 'createdAt', 'updatedAt']
const MINIMAL_ENTRY_FIELDS: EntryStampField[] = [
  'type', 'issuer', 'label', 'secret', 'algorithm', 'digits', 'period', 'tagIds', 'order', 'createdAt',
]

describe('compareStamp / maxStamp', () => {
  it('先按 logicalTime 升序，再按 deviceId 字典序升序', () => {
    expect(compareStamp({ logicalTime: 1, deviceId: 'a' }, { logicalTime: 2, deviceId: 'a' })).toBeLessThan(0)
    expect(compareStamp({ logicalTime: 2, deviceId: 'a' }, { logicalTime: 1, deviceId: 'z' })).toBeGreaterThan(0)
    expect(compareStamp({ logicalTime: 3, deviceId: 'a' }, { logicalTime: 3, deviceId: 'b' })).toBeLessThan(0)
    expect(compareStamp({ logicalTime: 3, deviceId: 'b' }, { logicalTime: 3, deviceId: 'a' })).toBeGreaterThan(0)
    expect(compareStamp({ logicalTime: 3, deviceId: 'a' }, { logicalTime: 3, deviceId: 'a' })).toBe(0)
  })

  it('maxStamp 处理 null/undefined 并返回全序较大者', () => {
    const lo: Stamp = { logicalTime: 1, deviceId: 'z' }
    const hi: Stamp = { logicalTime: 2, deviceId: 'a' }
    expect(maxStamp(null, null)).toBeNull()
    expect(maxStamp(undefined, undefined)).toBeNull()
    expect(maxStamp(null, undefined)).toBeNull()
    expect(maxStamp(null, lo)).toEqual(lo)
    expect(maxStamp(lo, null)).toEqual(lo)
    expect(maxStamp(undefined, lo)).toEqual(lo)
    expect(maxStamp(lo, undefined)).toEqual(lo)
    expect(maxStamp(lo, hi)).toEqual(hi)
    expect(maxStamp(hi, lo)).toEqual(hi)
    expect(maxStamp(hi, { logicalTime: 2, deviceId: 'a' })).toEqual(hi)
  })

  it('maxStamp 返回新 stamp 拷贝而非入参引用', () => {
    const a: Stamp = { logicalTime: 1, deviceId: 'a' }
    const b: Stamp = { logicalTime: 2, deviceId: 'b' }
    const hi = maxStamp(a, b)
    expect(hi).toEqual(b)
    expect(hi).not.toBe(b)
    const onlyA = maxStamp(null, a)
    expect(onlyA).toEqual(a)
    expect(onlyA).not.toBe(a)
    const onlyB = maxStamp(b, null)
    expect(onlyB).toEqual(b)
    expect(onlyB).not.toBe(b)
    const tie = maxStamp(a, { logicalTime: 1, deviceId: 'a' })
    expect(tie).toEqual(a)
    expect(tie).not.toBe(a)
  })
})

describe('sortTombstones', () => {
  it('返回新数组且确定性排序（kind, id, stamp），不修改输入', () => {
    const list: Tombstone[] = [
      { kind: 'tag', id: 't1', stamp: { logicalTime: 1, deviceId: 'a' } },
      { kind: 'entry', id: 'e2', stamp: { logicalTime: 2, deviceId: 'a' } },
      { kind: 'entry', id: 'e1', stamp: { logicalTime: 9, deviceId: 'z' } },
      { kind: 'entry', id: 'e1', stamp: { logicalTime: 3, deviceId: 'a' } },
    ]
    const frozen = deepFreeze([...list])
    const sorted = sortTombstones(frozen)
    expect(sorted).not.toBe(frozen)
    expect(sorted).toEqual([
      { kind: 'entry', id: 'e1', stamp: { logicalTime: 3, deviceId: 'a' } },
      { kind: 'entry', id: 'e1', stamp: { logicalTime: 9, deviceId: 'z' } },
      { kind: 'entry', id: 'e2', stamp: { logicalTime: 2, deviceId: 'a' } },
      { kind: 'tag', id: 't1', stamp: { logicalTime: 1, deviceId: 'a' } },
    ])
    expect(frozen).toEqual(list)
  })

  it('克隆墓碑元素与其 stamp，不共享入参引用', () => {
    const input = deepFreeze<Tombstone[]>([
      { kind: 'entry', id: 'e1', stamp: { logicalTime: 1, deviceId: 'a' } },
      { kind: 'tag', id: 't1', stamp: { logicalTime: 2, deviceId: 'b' } },
    ])
    const sorted = sortTombstones(input)
    expect(sorted).toEqual(input)
    for (const orig of input) {
      expect(sorted[0]).not.toBe(orig)
      expect(sorted[1]).not.toBe(orig)
      expect(sorted.some((t) => t.stamp === orig.stamp)).toBe(false)
    }
    expect(sorted[0]!.stamp).not.toBe(input[0]!.stamp)
    expect(sorted[1]!.stamp).not.toBe(input[1]!.stamp)
  })
})

describe('emptyMeta', () => {
  it('返回互相独立的空元数据对象', () => {
    const a = emptyMeta()
    const b = emptyMeta()
    expect(a).toEqual({ tombstones: [], conflicts: [], stamps: { entries: {}, tags: {} } })
    expect(a).not.toBe(b)
    expect(a.tombstones).not.toBe(b.tombstones)
    expect(a.conflicts).not.toBe(b.conflicts)
    expect(a.stamps).not.toBe(b.stamps)
    expect(a.stamps.entries).not.toBe(b.stamps.entries)
    expect(a.stamps.tags).not.toBe(b.stamps.tags)
    a.tombstones.push({ kind: 'entry', id: 'x', stamp: { logicalTime: 1, deviceId: 'd' } })
    expect(b.tombstones).toEqual([])
  })
})

describe('snapshotFromVault', () => {
  it('为每个存在字段与标签 name 写入同一 stamp，且剔除顶层 rev、不修改输入', () => {
    const full = makeEntry({
      uuid: 'e-full',
      counter: 7,
      note: 'n',
      icon: { kind: 'builtin', id: 'github' },
      matchRules: [{ strategy: 'host', pattern: 'github.com' }],
      tagIds: ['t1'],
      pinned: true,
      pin: '1234',
      updatedAt: 200,
      order: 2,
      createdAt: 50,
    })
    const minimal = makeEntry({ uuid: 'e-min', tagIds: ['t1'], order: 1, createdAt: 60 })
    const vault: Vault = deepFreeze({
      version: 2,
      entries: [full, minimal],
      tags: [{ id: 't1', name: 'Work' }, { id: 't2', name: 'Personal' }],
      updatedAt: 300,
      rev: 9,
    })
    const stamp: Stamp = { logicalTime: 5, deviceId: 'dev-a' }
    const snap = snapshotFromVault(vault, stamp)

    expect(snap.tombstones).toEqual([])
    expect(snap.conflicts).toEqual([])
    expect(snap.stamps.entries['e-full']).toBeDefined()
    expect(snap.stamps.entries['e-full']!.present).toEqual(stamp)
    expect(Object.keys(snap.stamps.entries['e-full']!.fields).sort()).toEqual([...FULL_ENTRY_FIELDS].sort())
    for (const f of FULL_ENTRY_FIELDS) {
      expect(snap.stamps.entries['e-full']!.fields[f]).toEqual(stamp)
    }
    expect(snap.stamps.entries['e-min']!.present).toEqual(stamp)
    expect(Object.keys(snap.stamps.entries['e-min']!.fields).sort()).toEqual([...MINIMAL_ENTRY_FIELDS].sort())
    for (const f of MINIMAL_ENTRY_FIELDS) {
      expect(snap.stamps.entries['e-min']!.fields[f]).toEqual(stamp)
    }
    expect(snap.stamps.entries['e-min']!.fields.counter).toBeUndefined()
    expect(snap.stamps.entries['e-min']!.fields.updatedAt).toBeUndefined()
    expect(snap.stamps.tags['t1']).toEqual({ present: stamp, name: stamp })
    expect(snap.stamps.tags['t2']).toEqual({ present: stamp, name: stamp })

    expect('rev' in snap.vault).toBe(false)
    expect(snap.vault.version).toBe(2)
    expect(snap.vault.entries).toEqual(vault.entries)
    expect(snap.vault.tags).toEqual(vault.tags)
    expect(snap.vault.updatedAt).toBe(300)
    expect(stamp).toEqual({ logicalTime: 5, deviceId: 'dev-a' })
  })
})

describe('stripVaultRev', () => {
  it('移除顶层 rev 且不修改输入', () => {
    const entry = makeEntry()
    const vault: Vault = deepFreeze({ version: 2, entries: [entry], tags: [], updatedAt: 1, rev: 7 })
    const stripped = stripVaultRev(vault)
    expect('rev' in stripped).toBe(false)
    expect(vault.rev).toBe(7)
    expect(stripped.version).toBe(2)
    expect(stripped.entries).toEqual([entry])
    expect(stripped.entries).not.toBe(vault.entries)
    expect(stripped.entries[0]).not.toBe(entry)
    expect(stripped.updatedAt).toBe(1)
  })

  it('无 rev 时返回等价的新对象', () => {
    const vault: Vault = { version: 2, entries: [], tags: [], updatedAt: 2 }
    const stripped = stripVaultRev(vault)
    expect(stripped).toEqual(vault)
    expect(stripped).not.toBe(vault)
  })
})

describe('normalizeSnapshot', () => {
  it('用 fallback 补齐缺失的条目/标签/字段 stamp，保留已有 stamp 且不修改输入', () => {
    const fallback: Stamp = { logicalTime: 42, deviceId: 'fallback' }
    const existing: Stamp = { logicalTime: 7, deviceId: 'existing' }
    const e1 = makeEntry({ uuid: 'e1', note: 'x', updatedAt: 9 })
    const e2 = makeEntry({ uuid: 'e2' })
    const snapshot = deepFreeze<SyncSnapshot>({
      vault: { version: 2, entries: [e1, e2], tags: [{ id: 't1', name: 'Work' }], updatedAt: 123 },
      tombstones: [],
      conflicts: [],
      stamps: {
        entries: {
          e1: { present: existing, fields: { label: existing } },
          orphan: { present: existing, fields: { note: existing } },
        },
        tags: {},
      },
    })
    const normalized = normalizeSnapshot(snapshot, fallback)
    expect(normalized).not.toBe(snapshot)
    expect(normalized.stamps).not.toBe(snapshot.stamps)
    expect(normalized.vault).toEqual(snapshot.vault)
    expect(normalized.tombstones).toEqual([])
    expect(normalized.conflicts).toEqual([])

    const n1 = normalized.stamps.entries['e1']
    expect(n1).toBeDefined()
    expect(n1!.present).toEqual(existing)
    expect(n1!.fields.label).toEqual(existing)
    expect(n1!.fields.label).not.toBe(existing)
    expect(n1!.fields.note).toEqual(fallback)
    expect(n1!.fields.updatedAt).toEqual(fallback)
    expect(Object.keys(n1!.fields).sort()).toEqual([
      ...ENTRY_SEMANTIC_FIELDS.filter((f) => f !== 'counter' && f !== 'icon' && f !== 'matchRules' && f !== 'pinned' && f !== 'pin'),
      'order', 'createdAt', 'updatedAt',
    ].sort())
    expect(n1!.fields.counter).toBeUndefined()

    const n2 = normalized.stamps.entries['e2']
    expect(n2!.present).toEqual(fallback)
    expect(Object.keys(n2!.fields).sort()).toEqual([...MINIMAL_ENTRY_FIELDS].sort())
    for (const f of MINIMAL_ENTRY_FIELDS) expect(n2!.fields[f]).toEqual(fallback)

    expect(normalized.stamps.entries['orphan']).toEqual({ present: existing, fields: { note: existing } })
    expect(normalized.stamps.tags['t1']).toEqual({ present: fallback, name: fallback })
    expect(snapshot.stamps.entries['e1']!.fields.note).toBeUndefined()
    expect('t1' in snapshot.stamps.tags).toBe(false)
  })

  it('兼容运行时缺省 stamps / 部分记录字段', () => {
    const fallback: Stamp = { logicalTime: 1, deviceId: 'f' }
    const existing: Stamp = { logicalTime: 2, deviceId: 'x' }
    const e1 = makeEntry({ uuid: 'e1' })
    const base = {
      vault: { version: 2 as const, entries: [e1], tags: [{ id: 't1', name: 'T' }], updatedAt: 1 },
      tombstones: [],
      conflicts: [],
    }
    const noStamps = normalizeSnapshot(base as unknown as SyncSnapshot, fallback)
    expect(noStamps.stamps.entries['e1']!.present).toEqual(fallback)
    expect(noStamps.stamps.tags['t1']).toEqual({ present: fallback, name: fallback })

    const noTagsTable = normalizeSnapshot({ ...base, stamps: { entries: {} } } as unknown as SyncSnapshot, fallback)
    expect(noTagsTable.stamps.tags['t1']).toEqual({ present: fallback, name: fallback })

    const noEntriesTable = normalizeSnapshot({ ...base, stamps: { tags: {} } } as unknown as SyncSnapshot, fallback)
    expect(noEntriesTable.stamps.entries['e1']!.present).toEqual(fallback)

    const partialRecord = normalizeSnapshot(
      {
        ...base,
        stamps: { entries: { e1: { present: existing } }, tags: { t1: { present: existing } } },
      } as unknown as SyncSnapshot,
      fallback,
    )
    expect(partialRecord.stamps.entries['e1']!.present).toEqual(existing)
    expect(partialRecord.stamps.entries['e1']!.fields.label).toEqual(fallback)
    expect(partialRecord.stamps.tags['t1']).toEqual({ present: existing, name: fallback })

    const sparse = normalizeSnapshot(
      {
        vault: {
          version: 2,
          entries: [makeEntry({ uuid: 'e1' }), makeEntry({ uuid: 'e2' })],
          tags: [{ id: 't1', name: 'T' }, { id: 't2', name: 'U' }],
          updatedAt: 1,
        },
        stamps: {
          entries: {
            e1: {},
            e2: { present: existing, fields: { label: undefined } },
          },
          tags: {
            t1: { name: existing },
            t2: { present: existing },
          },
        },
      } as unknown as SyncSnapshot,
      fallback,
    )
    expect(sparse.stamps.entries['e1']!.present).toEqual(fallback)
    expect(sparse.stamps.entries['e1']!.fields.label).toEqual(fallback)
    expect(sparse.stamps.entries['e2']!.present).toEqual(existing)
    expect(sparse.stamps.entries['e2']!.fields.label).toEqual(fallback)
    expect(sparse.stamps.tags['t1']).toEqual({ present: fallback, name: existing })
    expect(sparse.stamps.tags['t2']).toEqual({ present: existing, name: fallback })

    const noArrays = normalizeSnapshot(
      { vault: base.vault, stamps: { entries: {}, tags: {} } } as unknown as SyncSnapshot,
      fallback,
    )
    expect(noArrays.tombstones).toEqual([])
    expect(noArrays.conflicts).toEqual([])
  })

  it('补齐空快照并克隆 tombstone/conflict 元素，不共享嵌套引用', () => {
    const fallback: Stamp = { logicalTime: 3, deviceId: 'd' }
    const tomb: Tombstone = { kind: 'entry', id: 'gone', stamp: fallback }
    const conflict: ConflictRecord = {
      id: 'c1',
      kind: 'entry',
      targetId: 'e1',
      field: 'matchRules',
      base: [{ strategy: 'host', pattern: 'a' }],
      sides: [
        { value: [{ strategy: 'host', pattern: 'b' }], stamp: fallback },
        { value: null, stamp: { logicalTime: 4, deviceId: 'e' } },
      ],
      winner: 1,
      resolved: true,
      resolvedStamp: { logicalTime: 5, deviceId: 'r' },
    }
    const unresolved: ConflictRecord = {
      ...conflict,
      id: 'c2',
      resolved: false,
      resolvedStamp: null,
    }
    const s = deepFreeze<SyncSnapshot>({
      vault: { version: 2, entries: [], tags: [], updatedAt: 0 },
      tombstones: [tomb],
      conflicts: [conflict, unresolved],
      stamps: { entries: {}, tags: {} },
    })
    const n = normalizeSnapshot(s, fallback)
    expect(n.stamps).toEqual({ entries: {}, tags: {} })
    expect(n.tombstones).toEqual([tomb])
    expect(n.tombstones).not.toBe(s.tombstones)
    expect(n.tombstones[0]).not.toBe(tomb)
    expect(n.tombstones[0]!.stamp).not.toBe(tomb.stamp)
    expect(n.conflicts).toEqual([conflict, unresolved])
    expect(n.conflicts).not.toBe(s.conflicts)
    expect(n.conflicts[0]).not.toBe(conflict)
    expect(n.conflicts[0]!.sides).not.toBe(conflict.sides)
    expect(n.conflicts[0]!.sides[0]).not.toBe(conflict.sides[0])
    expect(n.conflicts[0]!.sides[1]).not.toBe(conflict.sides[1])
    expect(n.conflicts[0]!.sides[0]!.stamp).not.toBe(conflict.sides[0]!.stamp)
    expect(n.conflicts[0]!.sides[1]!.stamp).not.toBe(conflict.sides[1]!.stamp)
    expect(n.conflicts[0]!.sides[0]!.value).not.toBe(conflict.sides[0]!.value)
    expect(n.conflicts[0]!.sides[1]!.value).toBeNull()
    expect(n.conflicts[0]!.base).not.toBe(conflict.base)
    expect(n.conflicts[0]!.resolvedStamp).not.toBe(conflict.resolvedStamp)
    expect(n.conflicts[1]).not.toBe(unresolved)
    expect(n.conflicts[1]!.resolvedStamp).toBeNull()
  })

  it('返回的 vault 经 stripVaultRev 剔除顶层 rev 且为独立拷贝', () => {
    const fallback: Stamp = { logicalTime: 3, deviceId: 'd' }
    const entry = makeEntry({ tagIds: ['t1'] })
    const s = deepFreeze<SyncSnapshot>({
      vault: { version: 2, entries: [entry], tags: [{ id: 't1', name: 'T' }], updatedAt: 11, rev: 7 },
      tombstones: [],
      conflicts: [],
      stamps: { entries: {}, tags: {} },
    })
    const n = normalizeSnapshot(s, fallback)
    expect('rev' in n.vault).toBe(false)
    expect(s.vault.rev).toBe(7)
    expect(n.vault).not.toBe(s.vault)
    expect(n.vault).toEqual({ version: 2, entries: [entry], tags: [{ id: 't1', name: 'T' }], updatedAt: 11 })
    expect(n.vault.entries).not.toBe(s.vault.entries)
    expect(n.vault.entries[0]).not.toBe(s.vault.entries[0])
    expect(n.vault.entries[0]!.tagIds).not.toBe(s.vault.entries[0]!.tagIds)
    expect(n.vault.tags).not.toBe(s.vault.tags)
    expect(n.vault.tags[0]).not.toBe(s.vault.tags[0])
  })
})

describe('canonicalMeta', () => {
  const conflict = (id: string, resolved: boolean) => ({
    id,
    kind: 'entry' as const,
    targetId: 'e1',
    field: 'note',
    base: null,
    sides: [
      { value: 'a', stamp: { logicalTime: 1, deviceId: 'a' } },
      { value: 'b', stamp: { logicalTime: 2, deviceId: 'b' } },
    ] as [{ value: unknown; stamp: Stamp }, { value: unknown; stamp: Stamp }],
    winner: 1 as const,
    resolved,
    resolvedStamp: resolved ? { logicalTime: 3, deviceId: 'c' } : null,
  })

  it('对墓碑数组顺序、冲突数组顺序与对象键序不变', () => {
    const metaA = deepFreeze<SyncMetaState>({
      tombstones: [
        { kind: 'entry', id: 'e1', stamp: { logicalTime: 1, deviceId: 'a' } },
        { kind: 'tag', id: 't1', stamp: { logicalTime: 2, deviceId: 'b' } },
      ],
      conflicts: [conflict('c-a', false), conflict('c-b', true)],
      stamps: {
        entries: {
          e1: { present: { logicalTime: 1, deviceId: 'a' }, fields: { label: { logicalTime: 2, deviceId: 'b' }, note: { logicalTime: 1, deviceId: 'a' } } },
        },
        tags: { t1: { present: { logicalTime: 2, deviceId: 'b' }, name: { logicalTime: 1, deviceId: 'a' } } },
      },
    })
    const metaB: SyncMetaState = {
      stamps: {
        tags: { t1: { name: { deviceId: 'a', logicalTime: 1 }, present: { deviceId: 'b', logicalTime: 2 } } },
        entries: {
          e1: {
            fields: { note: { deviceId: 'a', logicalTime: 1 }, label: { deviceId: 'b', logicalTime: 2 } },
            present: { deviceId: 'a', logicalTime: 1 },
          },
        },
      },
      conflicts: [conflict('c-b', true), conflict('c-a', false)],
      tombstones: [
        { stamp: { deviceId: 'b', logicalTime: 2 }, id: 't1', kind: 'tag' },
        { stamp: { deviceId: 'a', logicalTime: 1 }, id: 'e1', kind: 'entry' },
      ],
    }
    expect(canonicalMeta(metaA)).toBe(canonicalMeta(metaB))
    expect(metaA.tombstones[0]!.id).toBe('e1')
    expect(metaA.conflicts[0]!.id).toBe('c-a')

    const metaDiff = structuredClone(metaA)
    metaDiff.stamps.entries['e1']!.fields.note = { logicalTime: 9, deviceId: 'a' }
    expect(canonicalMeta(metaDiff)).not.toBe(canonicalMeta(metaA))

    const metaDiffTomb = structuredClone(metaA)
    metaDiffTomb.tombstones[0]!.stamp.logicalTime = 9
    expect(canonicalMeta(metaDiffTomb)).not.toBe(canonicalMeta(metaA))

    const metaDiffConflict = structuredClone(metaA)
    metaDiffConflict.conflicts[0]!.resolved = true
    expect(canonicalMeta(metaDiffConflict)).not.toBe(canonicalMeta(metaA))
  })

  it('运行时缺省字段可规范化为空元数据；同 id 冲突按 canonicalJson tie-break', () => {
    const empty = canonicalMeta(emptyMeta())
    expect(empty).toBe('{"conflicts":[],"stamps":{"entries":{},"tags":{}},"tombstones":[]}')
    expect(canonicalMeta({} as unknown as SyncMetaState)).toBe(empty)
    expect(canonicalMeta({ tombstones: [], conflicts: [], stamps: {} } as unknown as SyncMetaState)).toBe(empty)
    expect(canonicalMeta({ tombstones: [], conflicts: [], stamps: { entries: {} } } as unknown as SyncMetaState)).toBe(empty)
    expect(canonicalMeta({ tombstones: [], conflicts: [], stamps: { tags: {} } } as unknown as SyncMetaState)).toBe(empty)
    const sameIdA = conflict('same', false)
    const sameIdB = { ...conflict('same', true), resolvedStamp: null }
    const m1 = canonicalMeta({ tombstones: [], conflicts: [sameIdA, sameIdB], stamps: { entries: {}, tags: {} } })
    const m2 = canonicalMeta({ tombstones: [], conflicts: [sameIdB, sameIdA], stamps: { entries: {}, tags: {} } })
    expect(m1).toBe(m2)
  })
})

describe('keys', () => {
  it('前缀常量与 key 生成格式', () => {
    expect(REF_PREFIX).toBe('refs/')
    expect(REV_PREFIX).toBe('revisions/')
    expect(refKey('d1')).toBe('refs/d1.json')
    expect(revisionKey('r1')).toBe('revisions/r1.rev')
  })

  it('refDeviceOf 解析 ref key，非 ref key 返回 null', () => {
    expect(refDeviceOf('refs/d1.json')).toBe('d1')
    expect(refDeviceOf(refKey('device-uuid-1'))).toBe('device-uuid-1')
    expect(refDeviceOf('revisions/r1.rev')).toBeNull()
    expect(refDeviceOf('')).toBeNull()
    expect(refDeviceOf('refs/d1')).toBeNull()
    expect(refDeviceOf('refs/d1.jsonx')).toBeNull()
    expect(refDeviceOf('other/d1.json')).toBeNull()
    expect(refDeviceOf('refs/.json')).toBeNull()
  })

  it('refDeviceOf 对含路径分隔符或 .. 的非法 key 返回 null（不抛错）', () => {
    for (const key of ['refs/a/b.json', 'refs/../d1.json', 'refs/a..b.json', 'refs\\d1.json', 'refs/a\\\\b.json']) {
      expect(refDeviceOf(key)).toBeNull()
    }
    expect(refDeviceOf(null as unknown as string)).toBeNull()
  })

  it('refKey / revisionKey 拒绝空值与含路径分隔符或 .. 的输入', () => {
    const bad = ['', 'a/b', 'a\\b', '..', 'a..b', '../evil', '/abs', 'x/..', 'x\\..\\y']
    for (const value of bad) {
      expect(() => refKey(value)).toThrow(Error)
      expect(() => revisionKey(value)).toThrow(Error)
    }
  })
})
