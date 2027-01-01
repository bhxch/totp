// packages/core/test/versionedSync/mergeState.test.ts
// Task 2：纯函数字段级三方合并 mergeState（A-01..A-11 / INV-8 / INV-9）
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { canonicalJson, sha256Hex, sha256HexSync } from '../../src/cloud/canonical'
import type { OtpEntry, Tag, Vault } from '../../src/model'
import {
  ENTRY_SEMANTIC_FIELDS,
  type ConflictRecord,
  type EntryStampField,
  type EntrySemanticField,
  type RevisionDoc,
  type Stamp,
  type StampTable,
  type SyncSnapshot,
  type Tombstone,
} from '../../src/sync/versioned/types'
import {
  canonicalMeta,
  compareStamp,
  makeConflictId,
  makeConflictIdSync,
  stripVaultRev,
} from '../../src/sync/versioned/stamps'
import { docToSnapshot, mergeState, type MergeStateResult } from '../../src/sync/versioned/mergeState'

const ENTRY_FIELDS_ALL: EntryStampField[] = [...ENTRY_SEMANTIC_FIELDS, 'order', 'createdAt', 'updatedAt']

const S1: Stamp = { logicalTime: 1, deviceId: 'base' }
const SA2: Stamp = { logicalTime: 2, deviceId: 'a' }
const SB2: Stamp = { logicalTime: 2, deviceId: 'b' }
const SA3: Stamp = { logicalTime: 3, deviceId: 'a' }
const SB3: Stamp = { logicalTime: 3, deviceId: 'b' }

function st(logicalTime: number, deviceId = 'a'): Stamp {
  return { logicalTime, deviceId }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v)
  }
  return value
}

function cl<T>(value: T): T {
  return structuredClone(value)
}

function entry(overrides: Partial<OtpEntry> = {}): OtpEntry {
  return {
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
    updatedAt: 200,
    ...overrides,
  }
}

/** 含全部可选字段的条目（字段表驱动测试用） */
function fullEntry(overrides: Partial<OtpEntry> = {}): OtpEntry {
  return entry({
    counter: 7,
    note: 'base-note',
    icon: { kind: 'builtin', id: 'github' },
    matchRules: [{ strategy: 'host', pattern: 'base.example' }],
    pinned: false,
    pin: '0000',
    tagIds: ['t0'],
    ...overrides,
  })
}

function tag(id: string, name: string): Tag {
  return { id, name }
}

interface StampOverride {
  present?: Stamp
  fields?: Partial<Record<EntryStampField, Stamp>>
  /** 统一覆盖该条目的 present 与全部存在字段 stamp */
  all?: Stamp
}

interface BuildSnapInput {
  entries?: OtpEntry[]
  tags?: Tag[]
  updatedAt?: number
  rev?: number
  stamp?: Stamp
  entryStamps?: Record<string, StampOverride>
  tagStamps?: Record<string, { present?: Stamp; name?: Stamp; all?: Stamp }>
  tombstones?: Tombstone[]
  conflicts?: ConflictRecord[]
}

function buildSnapshot(input: BuildSnapInput = {}): SyncSnapshot {
  const def = input.stamp ?? S1
  const entries = input.entries ?? []
  const tags = input.tags ?? []

  const entryTable: StampTable['entries'] = {}
  for (const e of entries) {
    const ov = input.entryStamps?.[e.uuid]
    const base = ov?.all ?? def
    const fields: Partial<Record<EntryStampField, Stamp>> = {}
    for (const f of ENTRY_FIELDS_ALL) {
      if ((e as unknown as Record<string, unknown>)[f] !== undefined) fields[f] = cl(base)
    }
    for (const [k, v] of Object.entries(ov?.fields ?? {})) {
      if (v !== undefined) fields[k as EntryStampField] = cl(v)
    }
    entryTable[e.uuid] = { present: cl(ov?.present ?? base), fields }
  }

  const tagTable: StampTable['tags'] = {}
  for (const t of tags) {
    const ov = input.tagStamps?.[t.id]
    const base = ov?.all ?? def
    tagTable[t.id] = { present: cl(ov?.present ?? base), name: cl(ov?.name ?? base) }
  }

  const vault: Vault = {
    version: 2,
    entries: entries.map((e) => cl(e)),
    tags: tags.map((t) => cl(t)),
    updatedAt: input.updatedAt ?? 0,
    ...(input.rev !== undefined ? { rev: input.rev } : {}),
  }
  return {
    vault,
    tombstones: (input.tombstones ?? []).map((t) => cl(t)),
    conflicts: (input.conflicts ?? []).map((c) => cl(c)),
    stamps: { entries: entryTable, tags: tagTable },
  }
}

function emptySnap(): SyncSnapshot {
  return buildSnapshot()
}

function findEntry(s: SyncSnapshot, id = 'e1'): OtpEntry | undefined {
  return s.vault.entries.find((e) => e.uuid === id)
}

function findTag(s: SyncSnapshot, id: string): Tag | undefined {
  return s.vault.tags.find((t) => t.id === id)
}

function entryStamps(s: SyncSnapshot, id = 'e1'): StampTable['entries'][string] {
  const rec = s.stamps.entries[id]
  if (!rec) throw new Error(`missing entry stamps for ${id}`)
  return rec
}

function tagStamps(s: SyncSnapshot, id: string): StampTable['tags'][string] {
  const rec = s.stamps.tags[id]
  if (!rec) throw new Error(`missing tag stamps for ${id}`)
  return rec
}

function expectSnapshotsEquivalent(a: SyncSnapshot, b: SyncSnapshot): void {
  expect(canonicalJson(stripVaultRev(a.vault))).toBe(canonicalJson(stripVaultRev(b.vault)))
  expect(canonicalMeta(a)).toBe(canonicalMeta(b))
  expect(canonicalJson(a.conflicts)).toBe(canonicalJson(b.conflicts))
}

function conflictOf(r: MergeStateResult, field: string, targetId = 'e1'): ConflictRecord {
  const c = r.createdConflicts.find((x) => x.field === field && x.targetId === targetId)
  if (!c) throw new Error(`missing created conflict ${targetId}.${field}`)
  return c
}

function tombstoneOf(s: SyncSnapshot, kind: 'entry' | 'tag', id: string): Tombstone | undefined {
  return s.tombstones.find((t) => t.kind === kind && t.id === id)
}

function makeConflict(overrides: Partial<ConflictRecord> & { id: string }): ConflictRecord {
  return {
    kind: 'entry',
    targetId: 'e1',
    field: 'note',
    base: null,
    sides: [
      { value: 'left', stamp: st(1, 'a') },
      { value: 'right', stamp: st(2, 'b') },
    ],
    winner: 1,
    resolved: false,
    resolvedStamp: null,
    ...overrides,
  }
}

describe('同步 sha256 与冲突 id', () => {
  it('sha256HexSync 与 Web Crypto sha256Hex 对空串、ASCII、UTF-8、跨块输入一致（node:crypto 校验）', async () => {
    const inputs: Array<string | Uint8Array> = [
      '',
      'abc',
      'a'.repeat(55),
      'a'.repeat(56),
      'a'.repeat(64),
      '中文-😀-test-'.repeat(20),
      new Uint8Array([0, 1, 2, 255, 128]),
    ]
    for (const input of inputs) {
      const expected = createHash('sha256').update(input).digest('hex')
      expect(sha256HexSync(input)).toBe(expected)
      expect(await sha256Hex(input)).toBe(expected)
      expect(sha256HexSync(input)).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it('makeConflictIdSync 与 makeConflictId 完全一致', async () => {
    const a = st(2, 'a')
    const b = st(2, 'b')
    expect(makeConflictIdSync('entry', 'e1', 'note', [b, a])).toBe(await makeConflictId('entry', 'e1', 'note', [a, b]))
  })
})

describe('docToSnapshot', () => {
  it('投影 RevisionDoc 为快照：剔除 rev 与文档字段、深拷贝不共享引用', () => {
    const baseSnap = buildSnapshot({
      entries: [fullEntry({ uuid: 'e1', tagIds: ['t0'] })],
      tags: [tag('t0', 'Work')],
      updatedAt: 77,
      rev: 9,
      tombstones: [{ kind: 'entry', id: 'gone', stamp: SA2 }],
      conflicts: [makeConflict({ id: 'c1', resolved: true, resolvedStamp: SA3 })],
    })
    const doc: RevisionDoc = deepFreeze({
      ...baseSnap,
      format: 1,
      id: 'rev-1',
      parents: ['p1'],
      deviceId: 'dev',
      generation: 2,
      logicalTime: 5,
      createdAt: 123,
    })
    const snap = docToSnapshot(doc)
    expect(snap).not.toBe(doc)
    expect('rev' in snap.vault).toBe(false)
    expect(snap.vault.version).toBe(2)
    expect(snap.vault.updatedAt).toBe(77)
    expect(snap.vault.entries).toEqual(doc.vault.entries)
    expect(snap.vault.tags).toEqual(doc.vault.tags)
    expect(snap.tombstones).toEqual(doc.tombstones)
    expect(snap.conflicts).toEqual(doc.conflicts)
    expect(snap.stamps).toEqual(doc.stamps)
    // 不共享引用
    expect(snap.vault.entries[0]).not.toBe(doc.vault.entries[0])
    expect(snap.vault.entries[0]!.tagIds).not.toBe(doc.vault.entries[0]!.tagIds)
    expect(snap.tombstones[0]).not.toBe(doc.tombstones[0])
    expect(snap.conflicts[0]).not.toBe(doc.conflicts[0])
    expect(snap.conflicts[0]!.sides).not.toBe(doc.conflicts[0]!.sides)
    expect(snap.stamps.entries['e1']).not.toBe(doc.stamps.entries['e1'])
    expect(snap.stamps.entries['e1']!.present).not.toBe(doc.stamps.entries['e1']!.present)
    // 结果可独立修改
    snap.vault.entries[0]!.note = 'changed'
    expect(doc.vault.entries[0]!.note).toBe('base-note')
  })
})

describe('A-01 新增与并集', () => {
  it('双方新增不同 uuid 取并集并按 order 再 uuid 排序；单方新增取新增；不修改入参', () => {
    const a = buildSnapshot({
      entries: [
        entry({ uuid: 'z', order: 2 }),
        entry({ uuid: 'b', order: 1 }),
      ],
      stamp: SA2,
    })
    const b = buildSnapshot({
      entries: [
        entry({ uuid: 'a', order: 1 }),
        entry({ uuid: 'c', order: 0 }),
      ],
      stamp: SB2,
    })
    deepFreeze(a)
    deepFreeze(b)
    const r = mergeState(null, a, b)
    expect(r.degraded).toBe(true)
    expect(r.createdConflicts).toEqual([])
    expect(r.snapshot.vault.entries.map((e) => e.uuid)).toEqual(['c', 'a', 'b', 'z'])
    expect(r.snapshot.tombstones).toEqual([])
    expect(canonicalJson(a)).toBe(canonicalJson(buildSnapshot({
      entries: [entry({ uuid: 'z', order: 2 }), entry({ uuid: 'b', order: 1 })],
      stamp: SA2,
    })))
  })

  it('仅一端新增与双方新增同 id 同值（stamp 不同）无冲突', () => {
    const withX = buildSnapshot({ entries: [fullEntry({ uuid: 'x', note: 'same' })], stamp: SA2 })
    const empty = emptySnap()
    // 仅一端新增（base 空快照，其它端未改）
    const r1 = mergeState(empty, empty, withX)
    expect(r1.createdConflicts).toEqual([])
    expect(findEntry(r1.snapshot, 'x')!.note).toBe('same')
    expect(entryStamps(r1.snapshot, 'x').fields.note).toEqual(SA2)

    const emptyBase = emptySnap()
    const r2 = mergeState(emptyBase, withX, empty)
    expect(r2.degraded).toBe(false)
    expect(findEntry(r2.snapshot, 'x')).toEqual(findEntry(withX, 'x'))

    // 双方同 id 同内容不同 stamp → 取之无冲突，stamp 取 max
    const a = buildSnapshot({ entries: [fullEntry({ uuid: 'x', note: 'same' })], stamp: SA2 })
    const b = buildSnapshot({ entries: [fullEntry({ uuid: 'x', note: 'same' })], stamp: SB3 })
    const r3 = mergeState(null, a, b)
    expect(r3.createdConflicts).toEqual([])
    expect(findEntry(r3.snapshot, 'x')).toEqual(findEntry(a, 'x'))
    expect(entryStamps(r3.snapshot, 'x').present).toEqual(SB3)
    expect(entryStamps(r3.snapshot, 'x').fields.note).toEqual(SB3)
    expect(r3.snapshot.vault.entries).toHaveLength(1)
  })

  it('base 为空快照与 null 的并集结果一致（除 degraded 标记）', () => {
    const a = buildSnapshot({ entries: [entry({ uuid: 'x' })], stamp: SA2 })
    const b = buildSnapshot({ entries: [entry({ uuid: 'y' })], stamp: SB2 })
    const rNull = mergeState(null, a, b)
    const rEmpty = mergeState(emptySnap(), a, b)
    expect(rNull.degraded).toBe(true)
    expect(rEmpty.degraded).toBe(false)
    expectSnapshotsEquivalent(rNull.snapshot, rEmpty.snapshot)
  })
})

describe('A-02 单方修改与字段级自动合并', () => {
  it('一方改 note 另一方未动 → 取改动方，无冲突，stamps 仅变更字段更新', () => {
    const base = buildSnapshot({ entries: [fullEntry()], stamp: S1 })
    const a = buildSnapshot({
      entries: [fullEntry({ note: 'a-note' })],
      entryStamps: { e1: { present: S1, fields: { note: SA2 } } },
    })
    const b = buildSnapshot({ entries: [fullEntry()], stamp: S1 })
    const r = mergeState(base, a, b)
    expect(r.createdConflicts).toEqual([])
    expect(findEntry(r.snapshot)!.note).toBe('a-note')
    const sts = entryStamps(r.snapshot)
    expect(sts.fields.note).toEqual(SA2)
    expect(sts.fields.label).toEqual(S1)
    expect(sts.fields.order).toEqual(S1)
    expect(sts.present).toEqual(S1)
    // 反向
    const r2 = mergeState(base, b, a)
    expectSnapshotsEquivalent(r.snapshot, r2.snapshot)
  })

  it('表驱动全部语义字段：单方修改各自被采用，其他字段保持 base 值与戳', () => {
    const fieldValues: Record<EntrySemanticField, unknown> = {
      type: 'hotp',
      issuer: 'GitLab',
      label: 'bob',
      secret: 'NEWSECRET',
      algorithm: 'SHA256',
      digits: 8,
      period: 60,
      counter: 11,
      note: 'changed',
      icon: { kind: 'stored', id: 'custom' },
      matchRules: [{ strategy: 'exact', pattern: 'https://new.example' }],
      tagIds: ['t0', 't1'],
      pinned: true,
      pin: '1234',
    }
    const baseEntry = fullEntry()
    const base = buildSnapshot({ entries: [baseEntry], tags: [tag('t0', 'T0'), tag('t1', 'T1')], stamp: S1 })

    for (const f of ENTRY_SEMANTIC_FIELDS) {
      const changed = { ...cl(baseEntry), [f]: cl(fieldValues[f]) } as OtpEntry
      const side = buildSnapshot({
        entries: [changed],
        tags: [tag('t0', 'T0'), tag('t1', 'T1')],
        entryStamps: { e1: { present: S1, fields: { [f]: SA2 } } },
      })
      for (const [left, right] of [[side, base], [base, side]] as const) {
        const r = mergeState(base, left, right)
        expect(r.createdConflicts).toEqual([])
        const merged = findEntry(r.snapshot)!
        expect((merged as unknown as Record<string, unknown>)[f]).toEqual(fieldValues[f])
        // 其他字段保持 base 值
        for (const other of ENTRY_SEMANTIC_FIELDS) {
          if (other === f) continue
          expect((merged as unknown as Record<string, unknown>)[other]).toEqual(
            (baseEntry as unknown as Record<string, unknown>)[other],
          )
        }
        const sts = entryStamps(r.snapshot)
        expect(sts.fields[f]).toEqual(SA2)
        for (const other of ENTRY_SEMANTIC_FIELDS) {
          if (other === f) continue
          expect(sts.fields[other]).toEqual(S1)
        }
        expect(sts.fields.order).toEqual(S1)
        expect(sts.fields.updatedAt).toEqual(S1)
      }
    }
  })

  it('双方改不同字段自动合并，无冲突且各自保留变更戳', () => {
    const base = buildSnapshot({ entries: [fullEntry()], stamp: S1 })
    const a = buildSnapshot({
      entries: [fullEntry({ note: 'a-note' })],
      entryStamps: { e1: { present: S1, fields: { note: SA2 } } },
    })
    const b = buildSnapshot({
      entries: [fullEntry({ issuer: 'GitLab' })],
      entryStamps: { e1: { present: S1, fields: { issuer: SB3 } } },
    })
    const r = mergeState(base, a, b)
    expect(r.createdConflicts).toEqual([])
    const merged = findEntry(r.snapshot)!
    expect(merged.note).toBe('a-note')
    expect(merged.issuer).toBe('GitLab')
    expect(merged.label).toBe('alice')
    const sts = entryStamps(r.snapshot)
    expect(sts.fields.note).toEqual(SA2)
    expect(sts.fields.issuer).toEqual(SB3)
    expect(sts.fields.label).toEqual(S1)
    const swapped = mergeState(base, b, a)
    expectSnapshotsEquivalent(r.snapshot, swapped.snapshot)
  })

  it('标签改名单边修改取改动方、双边不同改名冲突、标签按 id 排序', () => {
    const base = buildSnapshot({ tags: [tag('t2', 'Two'), tag('t1', 'One')], stamp: S1 })
    const a = buildSnapshot({
      tags: [tag('t2', 'Two'), tag('t1', 'One-A')],
      tagStamps: { t1: { present: S1, name: SA2 } },
    })
    const b = buildSnapshot({ tags: [tag('t2', 'Two'), tag('t1', 'One')], stamp: S1 })
    const r = mergeState(base, a, b)
    expect(r.createdConflicts).toEqual([])
    expect(r.snapshot.vault.tags.map((t) => t.id)).toEqual(['t1', 't2'])
    expect(findTag(r.snapshot, 't1')!.name).toBe('One-A')
    expect(tagStamps(r.snapshot, 't1')).toEqual({ present: S1, name: SA2 })

    const c = buildSnapshot({
      tags: [tag('t2', 'Two'), tag('t1', 'One-B')],
      tagStamps: { t1: { present: S1, name: SB3 } },
    })
    const r2 = mergeState(base, a, c)
    const conflict = conflictOf(r2, 'name', 't1')
    expect(conflict.kind).toBe('tag')
    expect(conflict.base).toBe('One')
    expect(conflict.sides.map((x) => x.value)).toEqual(['One-A', 'One-B'])
    expect(conflict.sides.map((x) => x.stamp)).toEqual([SA2, SB3])
    expect(conflict.winner).toBe(1)
    expect(findTag(r2.snapshot, 't1')!.name).toBe('One-B')
    expect(tagStamps(r2.snapshot, 't1').name).toEqual(SB3)
    expectSnapshotsEquivalent(r2.snapshot, mergeState(base, c, a).snapshot)
  })

  it('标签新增：不同 id 并集、同 id 同值无冲突、同 id 不同值逐字段冲突', () => {
    const a = buildSnapshot({ tags: [tag('t1', 'A')], stamp: SA2 })
    const b = buildSnapshot({ tags: [tag('t2', 'B')], stamp: SB2 })
    const r = mergeState(null, a, b)
    expect(r.createdConflicts).toEqual([])
    expect(r.snapshot.vault.tags.map((t) => t.id)).toEqual(['t1', 't2'])

    const sameA = buildSnapshot({ tags: [tag('t1', 'Same')], stamp: SA2 })
    const sameB = buildSnapshot({ tags: [tag('t1', 'Same')], stamp: SB3 })
    const r2 = mergeState(null, sameA, sameB)
    expect(r2.createdConflicts).toEqual([])
    expect(findTag(r2.snapshot, 't1')!.name).toBe('Same')
    expect(tagStamps(r2.snapshot, 't1').name).toEqual(SB3)

    const diffA = buildSnapshot({ tags: [tag('t1', 'A')], stamp: SA2 })
    const diffB = buildSnapshot({ tags: [tag('t1', 'B')], stamp: SB3 })
    const r3 = mergeState(null, diffA, diffB)
    const c = conflictOf(r3, 'name', 't1')
    expect(c.kind).toBe('tag')
    expect(c.base).toBeNull()
    expect(c.sides.map((x) => x.value)).toEqual(['A', 'B'])
    expect(c.winner).toBe(1)
    expect(findTag(r3.snapshot, 't1')!.name).toBe('B')
  })
})

describe('A-03 同字段冲突胜者与对称性', () => {
  it('logicalTime / deviceId 全序决定胜者，与墙钟 updatedAt 和参数顺序无关', async () => {
    const base = buildSnapshot({ entries: [fullEntry()], stamp: S1 })
    const cases: Array<{ as: Stamp; bs: Stamp; winner: 'a' | 'b' }> = [
      { as: st(2, 'a'), bs: st(2, 'b'), winner: 'b' },
      { as: st(3, 'a'), bs: st(2, 'z'), winner: 'a' },
      { as: st(2, 'z'), bs: st(3, 'a'), winner: 'b' },
      { as: st(4, 'b'), bs: st(4, 'a'), winner: 'a' },
    ]
    for (const c of cases) {
      const a = buildSnapshot({
        entries: [fullEntry({ note: 'A', updatedAt: 1 })],
        entryStamps: { e1: { present: S1, fields: { note: c.as, updatedAt: c.as } } },
      })
      const b = buildSnapshot({
        entries: [fullEntry({ note: 'B', updatedAt: 999999 })],
        entryStamps: { e1: { present: S1, fields: { note: c.bs, updatedAt: c.bs } } },
      })
      const r = mergeState(base, a, b)
      const conflict = conflictOf(r, 'note')
      const expectedValue = c.winner === 'a' ? 'A' : 'B'
      const winnerStamp = c.winner === 'a' ? c.as : c.bs
      const loserStamp = c.winner === 'a' ? c.bs : c.as
      expect(findEntry(r.snapshot)!.note).toBe(expectedValue)
      expect(entryStamps(r.snapshot).fields.note).toEqual(winnerStamp)
      expect(conflict.base).toBe('base-note')
      expect(conflict.sides[0]!.stamp).toEqual(
        compareStamp(c.as, c.bs) <= 0 ? c.as : c.bs,
      )
      expect(conflict.sides[1]!.stamp).toEqual(
        compareStamp(c.as, c.bs) <= 0 ? c.bs : c.as,
      )
      expect(compareStamp(conflict.sides[0]!.stamp, conflict.sides[1]!.stamp)).toBeLessThanOrEqual(0)
      expect(conflict.winner).toBe(1)
      expect(conflict.sides[conflict.winner]!.stamp).toEqual(winnerStamp)
      expect(conflict.sides[1 - conflict.winner]!.stamp).toEqual(loserStamp)
      expect(conflict.sides[conflict.winner]!.value).toBe(expectedValue)
      expect(conflict.sides[1 - conflict.winner]!.value).toBe(c.winner === 'a' ? 'B' : 'A')
      expect(conflict.resolved).toBe(false)
      expect(conflict.resolvedStamp).toBeNull()
      expect(conflict.id).toBe(
        await makeConflictId('entry', 'e1', 'note', [conflict.sides[0]!.stamp, conflict.sides[1]!.stamp]),
      )
      expect(r.createdConflicts).toHaveLength(1)
      expect(r.snapshot.conflicts).toEqual(r.createdConflicts)

      // 参数翻转：结果规范化等价（含 vault/meta/conflict id/winner/stamps）
      const swapped = mergeState(base, b, a)
      expectSnapshotsEquivalent(r.snapshot, swapped.snapshot)
      expect(swapped.createdConflicts).toEqual(r.createdConflicts)
      expect(findEntry(swapped.snapshot)!.note).toBe(expectedValue)
      expect(entryStamps(swapped.snapshot).fields.note).toEqual(winnerStamp)
    }
  })

  it('双方 stamp 完全相同时按 canonicalJson(value) 决出确定性胜者', () => {
    const base = buildSnapshot({ entries: [fullEntry()], stamp: S1 })
    const same = st(5, 'same')
    const a = buildSnapshot({
      entries: [fullEntry({ note: 'AAA' })],
      entryStamps: { e1: { present: S1, fields: { note: same } } },
    })
    const b = buildSnapshot({
      entries: [fullEntry({ note: 'BBB' })],
      entryStamps: { e1: { present: S1, fields: { note: same } } },
    })
    const r = mergeState(base, a, b)
    const c = conflictOf(r, 'note')
    expect(c.sides.map((x) => x.value)).toEqual(['AAA', 'BBB'])
    expect(c.winner).toBe(1)
    expect(c.id).toBe(makeConflictIdSync('entry', 'e1', 'note', [same, same], ['AAA', 'BBB']))
    expect(c.id).toBe(makeConflictIdSync('entry', 'e1', 'note', [same, same], ['BBB', 'AAA']))
    expect(findEntry(r.snapshot)!.note).toBe('BBB')
    expectSnapshotsEquivalent(r.snapshot, mergeState(base, b, a).snapshot)
  })

  it('base 缺失字段时冲突 base 记录为 null；胜者值写回且继承胜者戳', () => {
    const a = buildSnapshot({
      entries: [entry({ note: 'only-a' })],
      entryStamps: { e1: { present: SA2, fields: { note: SA2 } } },
    })
    const b = buildSnapshot({
      entries: [entry({ note: 'only-b' })],
      entryStamps: { e1: { present: SB2, fields: { note: SB2 } } },
    })
    const aBase = buildSnapshot({
      entries: [entry()],
      entryStamps: { e1: { present: S1 } },
    })
    const r = mergeState(aBase, a, b)
    const c = conflictOf(r, 'note')
    expect(c.base).toBeNull()
    expect(c.sides.map((x) => x.value)).toEqual(['only-a', 'only-b'])
    expect(c.sides.map((x) => x.stamp)).toEqual([SA2, SB2])
    expect(c.winner).toBe(1)
    expect(findEntry(r.snapshot)!.note).toBe('only-b')
    expect(entryStamps(r.snapshot).fields.note).toEqual(SB2)
  })
})

describe('A-04 tagIds 集合三方合并', () => {
  function tagIdSnap(tagIds: string[], fieldStamp: Stamp, extra?: Partial<OtpEntry>): SyncSnapshot {
    return buildSnapshot({
      entries: [fullEntry({ tagIds, ...extra })],
      tags: [tag('t0', 'T0'), tag('t1', 'T1'), tag('t2', 'T2')],
      entryStamps: { e1: { present: S1, fields: { tagIds: fieldStamp } } },
    })
  }

  it('(a) 双方各自新增不同元素 → 并集无冲突，字段戳取 max', () => {
    const base = tagIdSnap(['t0'], S1)
    const a = tagIdSnap(['t0', 't1'], SA2)
    const b = tagIdSnap(['t0', 't2'], SB3)
    const r = mergeState(base, a, b)
    expect(r.createdConflicts).toEqual([])
    expect(findEntry(r.snapshot)!.tagIds).toEqual(['t0', 't1', 't2'])
    expect(entryStamps(r.snapshot).fields.tagIds).toEqual(SB3)
    expectSnapshotsEquivalent(r.snapshot, mergeState(base, b, a).snapshot)
  })

  it('(b) 一方加 t1、另一方删 t0 → 保留新增 t1 + 传播删除 t0，按 Ruling A-04(b) 不记 RC', () => {
    // Ruling A-04(b)：不同元素增删按主设计 §7.3.4 均保留（新增保留、删除传播），不产生假冲突
    const base = tagIdSnap(['t0'], S1)
    const a = tagIdSnap(['t0', 't1'], SA2)
    const b = tagIdSnap([], SB2)
    const r = mergeState(base, a, b)
    expect(r.createdConflicts).toEqual([])
    expect(r.snapshot.conflicts).toEqual([])
    expect(findEntry(r.snapshot)!.tagIds).toEqual(['t1'])
    expect(entryStamps(r.snapshot).fields.tagIds).toEqual(SB2)
    expectSnapshotsEquivalent(r.snapshot, mergeState(base, b, a).snapshot)
  })

  it('(c) 双方各自删除不同元素 → 剩余集合正确', () => {
    const base = tagIdSnap(['t0', 't1', 't2'], S1)
    const a = tagIdSnap(['t0', 't2'], SA2)
    const b = tagIdSnap(['t0', 't1'], SB3)
    const r = mergeState(base, a, b)
    expect(r.createdConflicts).toEqual([])
    expect(findEntry(r.snapshot)!.tagIds).toEqual(['t0'])
    expect(entryStamps(r.snapshot).fields.tagIds).toEqual(SB3)
  })

  it('(d) 新增元素不被静默删除；base 缺失时并集保留新增且输出有序', () => {
    // 显式规则：base 不含的元素由一侧新增即保留（另一侧未拥有不视为删除）
    const base = tagIdSnap([], S1)
    const a = tagIdSnap(['t1'], SA2)
    const b = tagIdSnap(['t2'], SB2)
    const r = mergeState(base, a, b)
    expect(r.createdConflicts).toEqual([])
    expect(findEntry(r.snapshot)!.tagIds).toEqual(['t1', 't2'])

    // base=null 降级：一方有元素、另一方空集合，不推断删除，新增保留
    const degraded = mergeState(null, a, tagIdSnap([], SB2))
    expect(findEntry(degraded.snapshot)!.tagIds).toEqual(['t1'])
    expect(degraded.createdConflicts).toEqual([])

    // 一方新增 t1、另一方新增 t2 且删 t0（不同元素变更均保留）
    const base0 = tagIdSnap(['t0'], S1)
    const ours = tagIdSnap(['t0', 't1'], SA2)
    const theirs = tagIdSnap(['t2'], SB3)
    const r2 = mergeState(base0, ours, theirs)
    expect(findEntry(r2.snapshot)!.tagIds).toEqual(['t1', 't2'])
    expect(r2.createdConflicts).toEqual([])
    expectSnapshotsEquivalent(r2.snapshot, mergeState(base0, theirs, ours).snapshot)
  })
})

describe('A-05 删除 / 修改对撞', () => {
  it('(a) 删/改对撞：保留修改方条目 + present 冲突，删除侧值为 null，与戳大小无关', async () => {
    const baseEntry = fullEntry({ note: 'base-note' })
    const base = buildSnapshot({ entries: [baseEntry], stamp: S1 })
    const deletedSnap = buildSnapshot({
      tombstones: [{ kind: 'entry', id: 'e1', stamp: st(9, 'z') }],
    })
    const modifiedEntry = fullEntry({ note: 'modified-note' })
    const modifiedSnap = buildSnapshot({
      entries: [modifiedEntry],
      entryStamps: { e1: { present: SA3, fields: { note: SA3 } } },
    })

    for (const [left, right] of [[deletedSnap, modifiedSnap], [modifiedSnap, deletedSnap]] as const) {
      const r = mergeState(base, left, right)
      const kept = findEntry(r.snapshot)!
      expect(kept.note).toBe('modified-note')
      const c = conflictOf(r, 'present')
      expect(c.kind).toBe('entry')
      expect(c.targetId).toBe('e1')
      expect(c.base).toEqual(baseEntry)
      expect(c.sides.map((x) => x.value)).toEqual([expect.objectContaining({ note: 'modified-note' }), null])
      expect(c.sides.map((x) => x.stamp)).toEqual([SA3, st(9, 'z')])
      // 修改方戳较小但必须保留，winner 指向保留侧
      expect(c.sides[c.winner]!.value).not.toBeNull()
      expect(c.winner).toBe(0)
      expect(c.id).toBe(
        await makeConflictId('entry', 'e1', 'present', [c.sides[0]!.stamp, c.sides[1]!.stamp]),
      )
      expect(tombstoneOf(r.snapshot, 'entry', 'e1')).toBeUndefined()
      expect(entryStamps(r.snapshot)).toEqual({ present: SA3, fields: expect.objectContaining({ note: SA3 }) })
      expect(r.snapshot.conflicts).toEqual(r.createdConflicts)
      expect(r.createdConflicts).toHaveLength(1)
    }

    // 互换参数规范化等价
    expectSnapshotsEquivalent(
      mergeState(base, deletedSnap, modifiedSnap).snapshot,
      mergeState(base, modifiedSnap, deletedSnap).snapshot,
    )
  })

  it('(a2) 删/改对撞的冲突记录独立于 logicalTime 与 deviceId 的胜者顺序', () => {
    const base = buildSnapshot({ entries: [fullEntry()], stamp: S1 })
    const deletedSnap = buildSnapshot({ tombstones: [{ kind: 'entry', id: 'e1', stamp: st(2, 'a') }] })
    const modifiedSnap = buildSnapshot({
      entries: [fullEntry({ note: 'changed' })],
      entryStamps: { e1: { present: st(8, 'b'), fields: { note: st(8, 'b') } } },
    })
    const r = mergeState(base, modifiedSnap, deletedSnap)
    const c = conflictOf(r, 'present')
    expect(c.sides.map((x) => x.stamp)).toEqual([st(2, 'a'), st(8, 'b')])
    expect(c.winner).toBe(1)
    expect(findEntry(r.snapshot)!.note).toBe('changed')
  })

  it('(b) 双方都删 → 无条目且墓碑保留（取较新墓碑戳），无冲突', () => {
    const base = buildSnapshot({ entries: [fullEntry()], stamp: S1 })
    const a = buildSnapshot({ tombstones: [{ kind: 'entry', id: 'e1', stamp: st(3, 'a') }] })
    const b = buildSnapshot({ tombstones: [{ kind: 'entry', id: 'e1', stamp: st(6, 'b') }] })
    const r = mergeState(base, a, b)
    expect(findEntry(r.snapshot)).toBeUndefined()
    expect(r.createdConflicts).toEqual([])
    expect(tombstoneOf(r.snapshot, 'entry', 'e1')!.stamp).toEqual(st(6, 'b'))
    expect(r.snapshot.tombstones).toHaveLength(1)
    expectSnapshotsEquivalent(r.snapshot, mergeState(base, b, a).snapshot)
  })

  it('(c) 双方改为相同值 → 取值无冲突，戳取 max', () => {
    const base = buildSnapshot({ entries: [fullEntry()], stamp: S1 })
    const a = buildSnapshot({
      entries: [fullEntry({ note: 'same' })],
      entryStamps: { e1: { present: S1, fields: { note: SA2 } } },
    })
    const b = buildSnapshot({
      entries: [fullEntry({ note: 'same' })],
      entryStamps: { e1: { present: S1, fields: { note: SB3 } } },
    })
    const r = mergeState(base, a, b)
    expect(r.createdConflicts).toEqual([])
    expect(findEntry(r.snapshot)!.note).toBe('same')
    expect(entryStamps(r.snapshot).fields.note).toEqual(SB3)
  })

  it('(d) 一侧删、另一侧未动 → 删除生效并产生墓碑；无墓碑缺失回退 base present 戳', () => {
    const base = buildSnapshot({ entries: [fullEntry()], stamp: S1 })
    const deleted = buildSnapshot({ tombstones: [{ kind: 'entry', id: 'e1', stamp: st(5, 'a') }] })
    const unchanged = buildSnapshot({ entries: [fullEntry()], stamp: S1 })
    const r = mergeState(base, unchanged, deleted)
    expect(findEntry(r.snapshot)).toBeUndefined()
    expect(r.createdConflicts).toEqual([])
    expect(tombstoneOf(r.snapshot, 'entry', 'e1')!.stamp).toEqual(st(5, 'a'))
    expectSnapshotsEquivalent(r.snapshot, mergeState(base, deleted, unchanged).snapshot)

    // 缺失侧无墓碑（异常老数据）：删除仍生效，墓碑戳回退 base present stamp
    const missing = buildSnapshot({})
    const r2 = mergeState(base, unchanged, missing)
    expect(findEntry(r2.snapshot)).toBeUndefined()
    expect(tombstoneOf(r2.snapshot, 'entry', 'e1')!.stamp).toEqual(S1)
  })

  it('标签删/改对撞、双方都删、删/未动均与条目语义一致', () => {
    const base = buildSnapshot({ tags: [tag('t1', 'Work')], stamp: S1 })
    const del = buildSnapshot({ tombstones: [{ kind: 'tag', id: 't1', stamp: st(5, 'a') }] })
    const renamed = buildSnapshot({
      tags: [tag('t1', 'Work2')],
      tagStamps: { t1: { present: SA3, name: SA3 } },
    })
    const r = mergeState(base, del, renamed)
    expect(findTag(r.snapshot, 't1')!.name).toBe('Work2')
    const c = conflictOf(r, 'present', 't1')
    expect(c.kind).toBe('tag')
    expect(c.base).toEqual(tag('t1', 'Work'))
    expect(c.sides.map((x) => x.value)).toEqual([expect.objectContaining({ id: 't1', name: 'Work2' }), null])
    expect(c.sides[c.winner]!.value).not.toBeNull()
    expect(tombstoneOf(r.snapshot, 'tag', 't1')).toBeUndefined()

    const del2 = buildSnapshot({ tombstones: [{ kind: 'tag', id: 't1', stamp: st(7, 'b') }] })
    const r2 = mergeState(base, del, del2)
    expect(findTag(r2.snapshot, 't1')).toBeUndefined()
    expect(r2.createdConflicts).toEqual([])
    expect(tombstoneOf(r2.snapshot, 'tag', 't1')!.stamp).toEqual(st(7, 'b'))

    const unchanged = buildSnapshot({ tags: [tag('t1', 'Work')], stamp: S1 })
    const r3 = mergeState(base, unchanged, del)
    expect(findTag(r3.snapshot, 't1')).toBeUndefined()
    expect(r3.createdConflicts).toEqual([])
    expect(tombstoneOf(r3.snapshot, 'tag', 't1')!.stamp).toEqual(st(5, 'a'))
  })
})

describe('A-06 全语义字段冲突覆盖', () => {
  const ALT: Record<EntrySemanticField, [unknown, unknown] | null> = {
    type: ['hotp', 'steam'],
    issuer: ['GitLab', 'Bitbucket'],
    label: ['bob', 'carol'],
    secret: ['SECRET-A', 'SECRET-B'],
    algorithm: ['SHA256', 'SHA512'],
    digits: [8, 7],
    period: [60, 45],
    counter: [11, 12],
    note: ['note-a', 'note-b'],
    icon: [{ kind: 'builtin', id: 'gitlab' }, { kind: 'stored', id: 'custom' }],
    matchRules: [[{ strategy: 'host', pattern: 'a.example' }], [{ strategy: 'exact', pattern: 'b.example' }]],
    tagIds: null, // 集合字段按 A-04 三方集合合并，不产生字段冲突
    pinned: null, // 布尔字段仅有二值，无法双方改成不同且都异于 base；单独测同值无冲突
    pin: ['1111', '2222'],
  }

  it('表驱动每个标量/原子数组语义字段双方改不同值 → 仅该字段产生独立 RC，其余字段保持 base', () => {
    const baseEntry = fullEntry()
    const base = buildSnapshot({
      entries: [baseEntry],
      tags: [tag('t0', 'T0'), tag('t1', 'T1'), tag('t2', 'T2')],
      stamp: S1,
    })
    // 穷举约束：新增字段时 ALT 表必须补全
    const cover: Record<EntrySemanticField, true> = Object.fromEntries(
      ENTRY_SEMANTIC_FIELDS.map((f) => [f, true]),
    ) as Record<EntrySemanticField, true>
    expect(Object.keys(cover).sort()).toEqual([...ENTRY_SEMANTIC_FIELDS].sort())

    for (const f of ENTRY_SEMANTIC_FIELDS) {
      const pair = ALT[f]
      if (pair === null) continue
      const aEntry = { ...cl(baseEntry), [f]: cl(pair[0]) } as OtpEntry
      const bEntry = { ...cl(baseEntry), [f]: cl(pair[1]) } as OtpEntry
      const a = buildSnapshot({
        entries: [aEntry],
        tags: [tag('t0', 'T0'), tag('t1', 'T1'), tag('t2', 'T2')],
        entryStamps: { e1: { present: S1, fields: { [f]: SA2 } } },
      })
      const b = buildSnapshot({
        entries: [bEntry],
        tags: [tag('t0', 'T0'), tag('t1', 'T1'), tag('t2', 'T2')],
        entryStamps: { e1: { present: S1, fields: { [f]: SB3 } } },
      })
      const r = mergeState(base, a, b)
      expect(r.createdConflicts).toHaveLength(1)
      const c = r.createdConflicts[0]!
      expect(c.field).toBe(f)
      expect(c.targetId).toBe('e1')
      expect(c.base).toEqual((baseEntry as unknown as Record<string, unknown>)[f])
      expect(c.sides.map((x) => x.value)).toEqual([pair[0], pair[1]])
      expect(c.sides.map((x) => x.stamp)).toEqual([SA2, SB3])
      expect(c.winner).toBe(1)
      const merged = findEntry(r.snapshot)!
      expect((merged as unknown as Record<string, unknown>)[f]).toEqual(pair[1])
      const sts = entryStamps(r.snapshot)
      expect(sts.fields[f]).toEqual(SB3)
      // 未被修改字段仍为 base 值与戳
      for (const other of ENTRY_SEMANTIC_FIELDS) {
        if (other === f) continue
        expect((merged as unknown as Record<string, unknown>)[other]).toEqual(
          (baseEntry as unknown as Record<string, unknown>)[other],
        )
        expect(sts.fields[other]).toEqual(S1)
      }
      // 翻转参数对称
      const swapped = mergeState(base, b, a)
      expectSnapshotsEquivalent(r.snapshot, swapped.snapshot)
      expect(swapped.createdConflicts).toEqual(r.createdConflicts)
    }
  })

  it('布尔字段 pinned：单方改与双方改同值均无冲突', () => {
    const base = buildSnapshot({ entries: [fullEntry({ pinned: false })], stamp: S1 })
    const a = buildSnapshot({
      entries: [fullEntry({ pinned: true })],
      entryStamps: { e1: { present: S1, fields: { pinned: SA2 } } },
    })
    const unchanged = buildSnapshot({ entries: [fullEntry({ pinned: false })], stamp: S1 })
    const r1 = mergeState(base, a, unchanged)
    expect(r1.createdConflicts).toEqual([])
    expect(findEntry(r1.snapshot)!.pinned).toBe(true)
    expect(entryStamps(r1.snapshot).fields.pinned).toEqual(SA2)

    const b = buildSnapshot({
      entries: [fullEntry({ pinned: true })],
      entryStamps: { e1: { present: S1, fields: { pinned: SB3 } } },
    })
    const r2 = mergeState(base, a, b)
    expect(r2.createdConflicts).toEqual([])
    expect(findEntry(r2.snapshot)!.pinned).toBe(true)
    expect(entryStamps(r2.snapshot).fields.pinned).toEqual(SB3)
  })

  it('matchRules 数组整体原子：不同数组=单条冲突、相同数组无冲突（数组顺序敏感）', () => {
    const base = buildSnapshot({ entries: [fullEntry()], stamp: S1 })
    const rulesA = [{ strategy: 'host' as const, pattern: 'a.example' }]
    const rulesB = [{ strategy: 'host' as const, pattern: 'b.example' }]
    const a = buildSnapshot({
      entries: [fullEntry({ matchRules: rulesA })],
      entryStamps: { e1: { present: S1, fields: { matchRules: SA2 } } },
    })
    const b = buildSnapshot({
      entries: [fullEntry({ matchRules: rulesB })],
      entryStamps: { e1: { present: S1, fields: { matchRules: SB3 } } },
    })
    const r = mergeState(base, a, b)
    expect(r.createdConflicts).toHaveLength(1)
    const c = r.createdConflicts[0]!
    expect(c.field).toBe('matchRules')
    expect(c.base).toEqual([{ strategy: 'host', pattern: 'base.example' }])
    expect(c.sides.map((x) => x.value)).toEqual([rulesA, rulesB])
    expect(findEntry(r.snapshot)!.matchRules).toEqual(rulesB)
    expect(entryStamps(r.snapshot).fields.matchRules).toEqual(SB3)

    const bSame = buildSnapshot({
      entries: [fullEntry({ matchRules: rulesA })],
      entryStamps: { e1: { present: S1, fields: { matchRules: SB3 } } },
    })
    const r2 = mergeState(base, a, bSame)
    expect(r2.createdConflicts).toEqual([])
    expect(findEntry(r2.snapshot)!.matchRules).toEqual(rulesA)
    expect(entryStamps(r2.snapshot).fields.matchRules).toEqual(SB3)

    // 内容相同但顺序不同（原子数组）按不同值冲突
    const twoA = [{ strategy: 'host' as const, pattern: 'x' }, { strategy: 'host' as const, pattern: 'y' }]
    const twoB = [{ strategy: 'host' as const, pattern: 'y' }, { strategy: 'host' as const, pattern: 'x' }]
    const r3 = mergeState(
      base,
      buildSnapshot({
        entries: [fullEntry({ matchRules: twoA })],
        entryStamps: { e1: { present: S1, fields: { matchRules: SA2 } } },
      }),
      buildSnapshot({
        entries: [fullEntry({ matchRules: twoB })],
        entryStamps: { e1: { present: S1, fields: { matchRules: SB3 } } },
      }),
    )
    expect(r3.createdConflicts).toHaveLength(1)
    expect(r3.createdConflicts[0]!.field).toBe('matchRules')
  })

  it('可选字段缺失与改为 null 口径一致：base 缺失 + 一侧有值取有值侧', () => {
    const base = buildSnapshot({ entries: [fullEntry({ note: undefined, pin: undefined, counter: undefined })], stamp: S1 })
    const a = buildSnapshot({
      entries: [fullEntry({ note: 'added', pin: undefined, counter: undefined })],
      entryStamps: { e1: { present: S1, fields: { note: SA2 } } },
    })
    const b = buildSnapshot({ entries: [fullEntry({ note: undefined, pin: undefined, counter: undefined })], stamp: S1 })
    const r = mergeState(base, a, b)
    expect(r.createdConflicts).toEqual([])
    expect(findEntry(r.snapshot)!.note).toBe('added')
    expect(entryStamps(r.snapshot).fields.note).toEqual(SA2)
  })
})

describe('A-07 系统字段不产生冲突且确定性合并', () => {
  it('updatedAt 取 max、createdAt 取 min、无冲突且与参数顺序无关', () => {
    const base = buildSnapshot({ entries: [fullEntry({ updatedAt: 100, createdAt: 100 })], stamp: S1 })
    const a = buildSnapshot({
      entries: [fullEntry({ updatedAt: 500, createdAt: 50, note: 'a' })],
      entryStamps: { e1: { present: S1, fields: { updatedAt: st(2, 'a'), createdAt: st(2, 'a'), note: SA2 } } },
    })
    const b = buildSnapshot({
      entries: [fullEntry({ updatedAt: 300, createdAt: 200, issuer: 'GitLab' })],
      entryStamps: { e1: { present: S1, fields: { updatedAt: st(2, 'b'), createdAt: st(2, 'b'), issuer: SB2 } } },
    })
    const r = mergeState(base, a, b)
    expect(r.createdConflicts).toEqual([])
    const merged = findEntry(r.snapshot)!
    expect(merged.updatedAt).toBe(500)
    expect(merged.createdAt).toBe(50)
    expect(merged.note).toBe('a')
    expect(merged.issuer).toBe('GitLab')
    const sts = entryStamps(r.snapshot)
    // 系统字段双方都有值时 stamp 取字段戳全序较大者（st(2,'b') > st(2,'a')）
    expect(sts.fields.updatedAt).toEqual(st(2, 'b'))
    expect(sts.fields.createdAt).toEqual(st(2, 'b'))

    const swapped = mergeState(base, b, a)
    expectSnapshotsEquivalent(r.snapshot, swapped.snapshot)
    expect(findEntry(swapped.snapshot)!.updatedAt).toBe(500)
    expect(findEntry(swapped.snapshot)!.createdAt).toBe(50)
  })

  it('order 按字段戳较大者取，戳相同时按值确定性 tie-break；条目按 order 再 uuid 排序', () => {
    const base = buildSnapshot({ entries: [fullEntry({ order: 5 })], stamp: S1 })
    const a = buildSnapshot({
      entries: [fullEntry({ order: 2 })],
      entryStamps: { e1: { present: S1, fields: { order: st(5, 'a') } } },
    })
    const b = buildSnapshot({
      entries: [fullEntry({ order: 8 })],
      entryStamps: { e1: { present: S1, fields: { order: st(4, 'z') } } },
    })
    const r = mergeState(base, a, b)
    expect(r.createdConflicts).toEqual([])
    expect(findEntry(r.snapshot)!.order).toBe(2)
    expect(entryStamps(r.snapshot).fields.order).toEqual(st(5, 'a'))

    const tieA = buildSnapshot({
      entries: [fullEntry({ order: 3 })],
      entryStamps: { e1: { present: S1, fields: { order: st(5, 'x') } } },
    })
    const tieB = buildSnapshot({
      entries: [fullEntry({ order: 7 })],
      entryStamps: { e1: { present: S1, fields: { order: st(5, 'x') } } },
    })
    const rTie = mergeState(base, tieA, tieB)
    expect(rTie.createdConflicts).toEqual([])
    expect(findEntry(rTie.snapshot)!.order).toBe(7)
    expect(entryStamps(rTie.snapshot).fields.order).toEqual(st(5, 'x'))
    expectSnapshotsEquivalent(rTie.snapshot, mergeState(base, tieB, tieA).snapshot)

    const rSort = mergeState(
      null,
      buildSnapshot({
        entries: [entry({ uuid: 'b', order: 1 }), entry({ uuid: 'z', order: 0 })],
        entryStamps: { b: { present: SA2 }, z: { present: SA2 } },
      }),
      buildSnapshot({
        entries: [entry({ uuid: 'a', order: 1 })],
        entryStamps: { a: { present: SB2 } },
      }),
    )
    expect(rSort.snapshot.vault.entries.map((e) => e.uuid)).toEqual(['z', 'a', 'b'])
  })

  it('vault.updatedAt 取双方较大值，不产生冲突', () => {
    const base = buildSnapshot({ entries: [fullEntry()], updatedAt: 100, stamp: S1 })
    const a = buildSnapshot({
      entries: [fullEntry({ note: 'a' })],
      updatedAt: 300,
      entryStamps: { e1: { present: S1, fields: { note: SA2 } } },
    })
    const b = buildSnapshot({
      entries: [fullEntry({ issuer: 'GitLab' })],
      updatedAt: 500,
      entryStamps: { e1: { present: S1, fields: { issuer: SB2 } } },
    })
    const r = mergeState(base, a, b)
    expect(r.createdConflicts).toEqual([])
    expect(r.snapshot.vault.updatedAt).toBe(500)
    expect(mergeState(base, b, a).snapshot.vault.updatedAt).toBe(500)
    // base 的更大 updatedAt 不压过双方一致的当前值（幂等）
    const biggerBase = buildSnapshot({ entries: [fullEntry()], updatedAt: 999, stamp: S1 })
    const sameX = buildSnapshot({ entries: [fullEntry()], updatedAt: 42, stamp: SA2 })
    expect(mergeState(biggerBase, sameX, sameX).snapshot.vault.updatedAt).toBe(42)
  })

  it('缺 updatedAt 老数据不产生 NaN/undefined 且不凭空制造字段', () => {
    const oldEntry = (): OtpEntry => {
      const e = fullEntry()
      delete e.updatedAt
      return e
    }
    const base = buildSnapshot({ entries: [oldEntry()], stamp: S1 })
    const a = buildSnapshot({
      entries: [oldEntry()],
      entryStamps: { e1: { present: SA2 } },
    })
    const b = buildSnapshot({
      entries: [oldEntry()],
      entryStamps: { e1: { present: SB2 } },
    })
    const r = mergeState(base, a, b)
    expect(r.createdConflicts).toEqual([])
    const merged = findEntry(r.snapshot)!
    expect('updatedAt' in merged).toBe(false)
    expect('updatedAt' in entryStamps(r.snapshot).fields).toBe(false)
    expect(Number.isNaN(merged.updatedAt as unknown as number)).toBe(false)

    // 单侧补上 updatedAt：取定义值，无 NaN
    const withUpdated = buildSnapshot({
      entries: [fullEntry({ updatedAt: 50 })],
      entryStamps: { e1: { present: SB2, fields: { updatedAt: SB2 } } },
    })
    const r2 = mergeState(base, a, withUpdated)
    expect(r2.createdConflicts).toEqual([])
    expect(findEntry(r2.snapshot)!.updatedAt).toBe(50)
    expect(entryStamps(r2.snapshot).fields.updatedAt).toEqual(SB2)

    // 双方都缺 createdAt 也不应产生 undefined/NaN
    const noCreated = (): OtpEntry => {
      const e: Partial<OtpEntry> = fullEntry()
      delete e.createdAt
      return e as OtpEntry
    }
    const r3 = mergeState(
      buildSnapshot({ entries: [noCreated()], stamp: S1 }),
      buildSnapshot({ entries: [noCreated()], entryStamps: { e1: { present: SA2 } } }),
      buildSnapshot({ entries: [noCreated()], entryStamps: { e1: { present: SB2 } } }),
    )
    expect(findEntry(r3.snapshot)!.createdAt).toBeUndefined()
    expect(r3.snapshot.vault.updatedAt).toBe(0)
  })
})

describe('A-08 base=null 降级合并', () => {
  it('双方同 id 部分字段相同部分不同：相同字段直用，不同字段各自 RC，胜者按 stamp 全序', () => {
    const a = buildSnapshot({
      entries: [fullEntry({ note: 'A-note', issuer: 'Same', label: 'SameLabel', pin: '1111' })],
      entryStamps: {
        e1: {
          present: SA2,
          fields: { note: SA2, issuer: SA2, label: SA2, pin: SA2 },
        },
      },
    })
    const bEntry = fullEntry({ note: 'B-note', issuer: 'Same', label: 'SameLabel' })
    delete bEntry.pin
    const b = buildSnapshot({
      entries: [bEntry],
      entryStamps: {
        e1: {
          present: SB3,
          fields: { note: SB3, issuer: SB3, label: SB3 },
        },
      },
    })
    deepFreeze(a)
    deepFreeze(b)
    const r = mergeState(null, a, b)
    expect(r.degraded).toBe(true)
    const merged = findEntry(r.snapshot)!
    expect(merged.issuer).toBe('Same')
    expect(merged.label).toBe('SameLabel')
    expect(merged.note).toBe('B-note')
    expect(merged.pin).toBe('1111')
    expect(r.createdConflicts.map((c) => c.field)).toEqual(['note'])
    const c = conflictOf(r, 'note')
    expect(c.base).toBeNull()
    expect(c.sides.map((x) => x.value)).toEqual(['A-note', 'B-note'])
    expect(c.sides.map((x) => x.stamp)).toEqual([SA2, SB3])
    expect(c.winner).toBe(1)
    expect(entryStamps(r.snapshot).fields.issuer).toEqual(SB3)
    expect(entryStamps(r.snapshot).fields.pin).toEqual(SA2)
    expect(entryStamps(r.snapshot).present).toEqual(SB3)
    expectSnapshotsEquivalent(r.snapshot, mergeState(null, b, a).snapshot)
  })

  it('无墓碑的缺失不推断删除（并集保留）；仅墓碑判定删除', () => {
    const withX = buildSnapshot({ entries: [entry({ uuid: 'x', note: 'kept' })], stamp: SA2 })
    const withY = buildSnapshot({ entries: [entry({ uuid: 'y' })], stamp: SB2 })
    const r = mergeState(null, withX, withY)
    expect(r.snapshot.vault.entries.map((e) => e.uuid)).toEqual(['x', 'y'])
    expect(r.createdConflicts).toEqual([])

    const empty = emptySnap()
    const r2 = mergeState(null, withX, empty)
    expect(findEntry(r2.snapshot, 'x')!.note).toBe('kept')
    expect(r2.createdConflicts).toEqual([])

    // 仅一方墓碑、另一方缺失 → 删除并保留墓碑
    const tombX = buildSnapshot({ tombstones: [{ kind: 'entry', id: 'x', stamp: st(5, 'a') }] })
    const r3 = mergeState(null, tombX, empty)
    expect(findEntry(r3.snapshot, 'x')).toBeUndefined()
    expect(tombstoneOf(r3.snapshot, 'entry', 'x')!.stamp).toEqual(st(5, 'a'))
    expect(r3.createdConflicts).toEqual([])

    // 两方不同墓碑戳取 max
    const tombX2 = buildSnapshot({ tombstones: [{ kind: 'entry', id: 'x', stamp: st(7, 'b') }] })
    const r4 = mergeState(null, tombX, tombX2)
    expect(tombstoneOf(r4.snapshot, 'entry', 'x')!.stamp).toEqual(st(7, 'b'))
  })

  it('一方有墓碑：present stamp > tombstone 保留条目并记 present 冲突；否则删除并保留条目值于 RC', () => {
    const presentSnap = buildSnapshot({
      entries: [entry({ uuid: 'x', note: 'modified' })],
      entryStamps: { x: { present: st(6, 'b'), fields: { note: st(6, 'b') } } },
    })
    const tombSnap = buildSnapshot({ tombstones: [{ kind: 'entry', id: 'x', stamp: st(5, 'a') }] })

    // present 更新 → 保留条目、移除墓碑、记冲突
    const keep = mergeState(null, presentSnap, tombSnap)
    expect(findEntry(keep.snapshot, 'x')!.note).toBe('modified')
    expect(tombstoneOf(keep.snapshot, 'entry', 'x')).toBeUndefined()
    const kc = conflictOf(keep, 'present', 'x')
    expect(kc.base).toBeNull()
    expect(kc.sides.map((x) => x.stamp)).toEqual([st(5, 'a'), st(6, 'b')])
    expect(kc.sides[0]!.value).toBeNull()
    expect(kc.sides[1]!.value).toEqual(expect.objectContaining({ uuid: 'x', note: 'modified' }))
    expect(kc.winner).toBe(1)
    expectSnapshotsEquivalent(keep.snapshot, mergeState(null, tombSnap, presentSnap).snapshot)

    // tombstone 更新 → 删除、保留墓碑、条目值进入冲突败者侧
    const oldPresent = buildSnapshot({
      entries: [entry({ uuid: 'x', note: 'stale' })],
      entryStamps: { x: { present: st(3, 'b'), fields: { note: st(3, 'b') } } },
    })
    const del = mergeState(null, oldPresent, tombSnap)
    expect(findEntry(del.snapshot, 'x')).toBeUndefined()
    expect(tombstoneOf(del.snapshot, 'entry', 'x')!.stamp).toEqual(st(5, 'a'))
    const dc = conflictOf(del, 'present', 'x')
    expect(dc.base).toBeNull()
    expect(dc.sides.map((s) => s.stamp)).toEqual([st(3, 'b'), st(5, 'a')])
    expect(dc.sides[0]!.value).toEqual(expect.objectContaining({ uuid: 'x', note: 'stale' }))
    expect(dc.sides[1]!.value).toBeNull()
    expect(dc.winner).toBe(1)
    expect(dc.sides[1 - dc.winner]!.value).toEqual(expect.objectContaining({ note: 'stale' }))
    expectSnapshotsEquivalent(del.snapshot, mergeState(null, tombSnap, oldPresent).snapshot)

    // stamp 相等：不满足 present > tombstone → 删除生效，且结果确定对称
    const equalPresent = buildSnapshot({
      entries: [entry({ uuid: 'x' })],
      entryStamps: { x: { present: st(5, 'a') } },
    })
    const equalDel = mergeState(null, equalPresent, tombSnap)
    expect(findEntry(equalDel.snapshot, 'x')).toBeUndefined()
    expect(tombstoneOf(equalDel.snapshot, 'entry', 'x')!.stamp).toEqual(st(5, 'a'))
    expectSnapshotsEquivalent(equalDel.snapshot, mergeState(null, tombSnap, equalPresent).snapshot)
  })

  it('标签在 base=null 下同样按墓碑判定删除；无墓碑缺失并集保留', () => {
    const present = buildSnapshot({ tags: [tag('t1', 'Work')], stamp: st(6, 'b') })
    const tomb = buildSnapshot({ tombstones: [{ kind: 'tag', id: 't1', stamp: st(5, 'a') }] })
    const keep = mergeState(null, present, tomb)
    expect(findTag(keep.snapshot, 't1')!.name).toBe('Work')
    expect(tombstoneOf(keep.snapshot, 'tag', 't1')).toBeUndefined()
    const kc = conflictOf(keep, 'present', 't1')
    expect(kc.kind).toBe('tag')
    expect(kc.base).toBeNull()
    expect(kc.winner).toBe(1)
    expect(kc.sides[1]!.value).toEqual(expect.objectContaining({ id: 't1', name: 'Work' }))
    expectSnapshotsEquivalent(keep.snapshot, mergeState(null, tomb, present).snapshot)

    const oldTag = buildSnapshot({ tags: [tag('t1', 'Old')], stamp: st(3, 'b') })
    const del = mergeState(null, oldTag, tomb)
    expect(findTag(del.snapshot, 't1')).toBeUndefined()
    expect(tombstoneOf(del.snapshot, 'tag', 't1')!.stamp).toEqual(st(5, 'a'))
    const c = conflictOf(del, 'present', 't1')
    expect(c.kind).toBe('tag')
    expect(c.sides[1 - c.winner]!.value).toEqual(expect.objectContaining({ id: 't1', name: 'Old' }))
    expectSnapshotsEquivalent(del.snapshot, mergeState(null, tomb, oldTag).snapshot)
  })
})

describe('A-11 冲突记录身份、合并与裁剪', () => {
  it('同碰撞输入参数翻转/不同端生成同一 id，修改 stamp 生成新 id', async () => {
    const base = buildSnapshot({ entries: [fullEntry()], stamp: S1 })
    const a = buildSnapshot({
      entries: [fullEntry({ note: 'A' })],
      entryStamps: { e1: { present: S1, fields: { note: st(2, 'a') } } },
    })
    const b = buildSnapshot({
      entries: [fullEntry({ note: 'B' })],
      entryStamps: { e1: { present: S1, fields: { note: st(2, 'b') } } },
    })
    const r1 = mergeState(base, a, b)
    const r2 = mergeState(base, b, a)
    const id1 = conflictOf(r1, 'note').id
    const id2 = conflictOf(r2, 'note').id
    expect(id1).toBe(id2)
    expect(id1).toBe(await makeConflictId('entry', 'e1', 'note', [st(2, 'a'), st(2, 'b')]))
    expect(id1).toBe(makeConflictIdSync('entry', 'e1', 'note', [st(2, 'b'), st(2, 'a')]))

    const bChanged = buildSnapshot({
      entries: [fullEntry({ note: 'B' })],
      entryStamps: { e1: { present: S1, fields: { note: st(3, 'b') } } },
    })
    const r3 = mergeState(base, a, bChanged)
    expect(conflictOf(r3, 'note').id).not.toBe(id1)
  })

  it('冲突集合按 id 并集：resolved OR、resolvedStamp max，重复记录去重', () => {
    const c1a = makeConflict({ id: 'c1', resolved: true, resolvedStamp: st(2, 'a') })
    const c1b = makeConflict({ id: 'c1', resolved: false, resolvedStamp: st(5, 'b') })
    const c2 = makeConflict({ id: 'c2', resolved: false, resolvedStamp: null, field: 'label' })
    const a = buildSnapshot({ conflicts: [c1a, c2, c2] })
    const b = buildSnapshot({ conflicts: [c1b, c1a] })
    const r = mergeState(null, a, b)
    expect(r.createdConflicts).toEqual([])
    const byId = new Map(r.snapshot.conflicts.map((c) => [c.id, c]))
    expect(r.snapshot.conflicts).toHaveLength(2)
    const mergedC1 = byId.get('c1')!
    expect(mergedC1.resolved).toBe(true)
    expect(mergedC1.resolvedStamp).toEqual(st(5, 'b'))
    expect(byId.get('c2')!.resolved).toBe(false)
    expect(byId.get('c2')!.resolvedStamp).toBeNull()
    expectSnapshotsEquivalent(r.snapshot, mergeState(null, b, a).snapshot)

    // resolved 不回退：resolved=true 与 resolved=false 合并仍 true
    const r2 = mergeState(null, buildSnapshot({ conflicts: [c1a] }), buildSnapshot({ conflicts: [makeConflict({ id: 'c1', resolved: false, resolvedStamp: null })] }))
    expect(r2.snapshot.conflicts[0]!.resolved).toBe(true)
    expect(r2.snapshot.conflicts[0]!.resolvedStamp).toEqual(st(2, 'a'))
  })

  it('已解决超过 100 条按 (resolvedStamp,id) 确定性保留最新 100，未解决全部保留', () => {
    const resolved: ConflictRecord[] = []
    for (let i = 1; i <= 105; i++) {
      resolved.push(
        makeConflict({
          id: `r${String(i).padStart(3, '0')}`,
          field: `f${i}`,
          resolved: true,
          resolvedStamp: st(i, 'a'),
        }),
      )
    }
    // 同一 resolvedStamp 的两个并列记录验证 id tie-break（保留较大 id）
    resolved.push(
      makeConflict({ id: 'tie-a', field: 'tie', resolved: true, resolvedStamp: st(200, 'z') }),
      makeConflict({ id: 'tie-b', field: 'tie', resolved: true, resolvedStamp: st(200, 'z') }),
    )
    const unresolved: ConflictRecord[] = []
    for (let i = 1; i <= 5; i++) {
      unresolved.push(makeConflict({ id: `u${i}`, field: `uf${i}`, resolved: false, resolvedStamp: null }))
    }
    const all = [...resolved, ...unresolved]
    const a = buildSnapshot({ conflicts: all.slice(0, 60) })
    const b = buildSnapshot({ conflicts: all.slice(60) })
    const r = mergeState(null, a, b)
    expect(r.createdConflicts).toEqual([])
    const resolvedKept = r.snapshot.conflicts.filter((c) => c.resolved)
    const unresolvedKept = r.snapshot.conflicts.filter((c) => !c.resolved)
    expect(resolvedKept).toHaveLength(100)
    expect(unresolvedKept).toHaveLength(5)
    // 保留 stamp 最大 100 条：200 的两条 + 105..8（98 条）；r1..r7 被裁掉
    const keptIds = new Set(resolvedKept.map((c) => c.id))
    expect(keptIds.has('tie-a')).toBe(true)
    expect(keptIds.has('tie-b')).toBe(true)
    for (let i = 8; i <= 105; i++) expect(keptIds.has(`r${String(i).padStart(3, '0')}`)).toBe(true)
    for (let i = 1; i <= 7; i++) expect(keptIds.has(`r${String(i).padStart(3, '0')}`)).toBe(false)
    expect(unresolvedKept.map((c) => c.id).sort()).toEqual(['u1', 'u2', 'u3', 'u4', 'u5'])
    // 两端同一集合、顺序确定
    expectSnapshotsEquivalent(r.snapshot, mergeState(null, b, a).snapshot)
    expect(r.snapshot.conflicts).toEqual(mergeState(null, b, a).snapshot.conflicts)
  })

  it('超过 100 条时并列 resolvedStamp 裁剪边界按 id 升序保留较大者，resolvedStamp=null 视为最旧', () => {
    const list: ConflictRecord[] = [
      makeConflict({ id: 'null-resolved', field: 'nf', resolved: true, resolvedStamp: null }),
    ]
    for (let i = 1; i <= 101; i++) {
      list.push(
        makeConflict({ id: `s${String(i).padStart(3, '0')}`, field: 'f', resolved: true, resolvedStamp: st(1, 'a') }),
      )
    }
    const r = mergeState(
      null,
      buildSnapshot({ conflicts: list.slice(0, 50) }),
      buildSnapshot({ conflicts: list.slice(50) }),
    )
    const kept = new Set(r.snapshot.conflicts.map((c) => c.id))
    expect(kept.has('null-resolved')).toBe(false)
    expect(kept.has('s001')).toBe(false) // 同 stamp 时保留 id 较大的 100 条（s002..s101）
    expect(kept.has('s002')).toBe(true)
    expect(kept.has('s101')).toBe(true)
    expect(r.snapshot.conflicts).toHaveLength(100)
  })
})

describe('边界与运行时畸形输入', () => {
  it('入参可选字段为 undefined 时输出干净剔除，不携带 undefined 键', () => {
    const withUndef = { ...entry({ uuid: 'x' }), note: undefined } as unknown as OtpEntry
    const snap = buildSnapshot({ entries: [withUndef], stamp: SA2 })
    const r = mergeState(null, snap, emptySnap())
    const out = findEntry(r.snapshot, 'x')!
    expect('note' in out).toBe(false)
    expect(Object.values(out as unknown as Record<string, unknown>).every((v) => v !== undefined)).toBe(true)
  })

  it('updatedAt 仅一侧存在且参数翻转时同样取定义值', () => {
    const oldEntry = (): OtpEntry => {
      const e = fullEntry()
      delete e.updatedAt
      return e
    }
    const base = buildSnapshot({ entries: [oldEntry()], stamp: S1 })
    const oldSnap = buildSnapshot({ entries: [oldEntry()], entryStamps: { e1: { present: SA2 } } })
    const withUpdated = buildSnapshot({
      entries: [fullEntry({ updatedAt: 50 })],
      entryStamps: { e1: { present: SB2, fields: { updatedAt: SB2 } } },
    })
    const r = mergeState(base, withUpdated, oldSnap)
    expect(r.createdConflicts).toEqual([])
    expect(findEntry(r.snapshot)!.updatedAt).toBe(50)
    expect(entryStamps(r.snapshot).fields.updatedAt).toEqual(SB2)
  })

  it('同一快照内重复墓碑按较新戳折叠且与输入顺序无关', () => {
    const asc = buildSnapshot({
      tombstones: [
        { kind: 'entry', id: 'x', stamp: st(3, 'a') },
        { kind: 'entry', id: 'x', stamp: st(5, 'b') },
      ],
    })
    const desc = buildSnapshot({
      tombstones: [
        { kind: 'entry', id: 'x', stamp: st(5, 'b') },
        { kind: 'entry', id: 'x', stamp: st(3, 'a') },
      ],
    })
    for (const snap of [asc, desc]) {
      const r = mergeState(null, snap, emptySnap())
      expect(r.snapshot.tombstones).toEqual([{ kind: 'entry', id: 'x', stamp: st(5, 'b') }])
      expect(r.createdConflicts).toEqual([])
    }
  })

  it('tagIds 双方都移除同一元素时该元素消失', () => {
    const base = buildSnapshot({ entries: [fullEntry({ tagIds: ['t0'] })], stamp: S1 })
    const a = buildSnapshot({
      entries: [fullEntry({ tagIds: [] })],
      entryStamps: { e1: { present: S1, fields: { tagIds: SA2 } } },
    })
    const b = buildSnapshot({
      entries: [fullEntry({ tagIds: [] })],
      entryStamps: { e1: { present: S1, fields: { tagIds: SB3 } } },
    })
    const r = mergeState(base, a, b)
    expect(findEntry(r.snapshot)!.tagIds).toEqual([])
    expect(r.createdConflicts).toEqual([])
    expect(entryStamps(r.snapshot).fields.tagIds).toEqual(SB3)
  })

  it('base 墓碑未变时的重建只取重建方且不产生误报冲突；墓碑戳相同时删除', () => {
    // base 处于“已删除”状态；A 以更新戳重建，B 原样保留墓碑（未变）→ 取重建，无冲突
    const base = buildSnapshot({ tombstones: [{ kind: 'entry', id: 'x', stamp: st(5, 'a') }] })
    const recreated = buildSnapshot({
      entries: [entry({ uuid: 'x', note: 'reborn' })],
      entryStamps: { x: { present: st(7, 'b'), fields: { note: st(7, 'b') } } },
    })
    const unchangedTomb = buildSnapshot({ tombstones: [{ kind: 'entry', id: 'x', stamp: st(5, 'a') }] })
    const keep = mergeState(base, recreated, unchangedTomb)
    expect(findEntry(keep.snapshot, 'x')!.note).toBe('reborn')
    expect(tombstoneOf(keep.snapshot, 'entry', 'x')).toBeUndefined()
    expect(keep.createdConflicts).toEqual([])

    // 重建戳不大于 base 墓碑 → 删除生效，不产生冲突
    const stale = buildSnapshot({
      entries: [entry({ uuid: 'x' })],
      entryStamps: { x: { present: st(5, 'a') } },
    })
    const staleDel = mergeState(base, stale, unchangedTomb)
    expect(findEntry(staleDel.snapshot, 'x')).toBeUndefined()
    expect(tombstoneOf(staleDel.snapshot, 'entry', 'x')!.stamp).toEqual(st(5, 'a'))
    expect(staleDel.createdConflicts).toEqual([])

    // 另一侧墓碑戳已变化（相对 base）→ 对撞记 present 冲突；重建更新则保留并记冲突
    const newerTomb = buildSnapshot({ tombstones: [{ kind: 'entry', id: 'x', stamp: st(6, 'c') }] })
    const collide = mergeState(base, recreated, newerTomb)
    expect(findEntry(collide.snapshot, 'x')!.note).toBe('reborn')
    expect(tombstoneOf(collide.snapshot, 'entry', 'x')).toBeUndefined()
    const c = conflictOf(collide, 'present', 'x')
    expect(c.base).toBeNull()
    expect(c.sides[0]!.stamp).toEqual(st(6, 'c'))
    expect(c.sides[1]!.stamp).toEqual(st(7, 'b'))
    expect(c.winner).toBe(1)

    // base 无墓碑而另一端有墓碑 → 对撞（base 非 null 但 bt=null 分支）
    const baseNoTomb = buildSnapshot()
    const collided = mergeState(baseNoTomb, recreated, newerTomb)
    expect(findEntry(collided.snapshot, 'x')!.note).toBe('reborn')
    expect(conflictOf(collided, 'present', 'x').base).toBeNull()

    // 另一侧无实体也无墓碑、base 有墓碑：不构成对撞冲突；重建更新保留，陈旧则删除
    const absent = buildSnapshot()
    const keep2 = mergeState(base, recreated, absent)
    expect(findEntry(keep2.snapshot, 'x')!.note).toBe('reborn')
    expect(keep2.createdConflicts).toEqual([])
    const del2 = mergeState(base, stale, absent)
    expect(findEntry(del2.snapshot, 'x')).toBeUndefined()
    expect(tombstoneOf(del2.snapshot, 'entry', 'x')!.stamp).toEqual(st(5, 'a'))
    expect(del2.createdConflicts).toEqual([])
  })

  it('部分省略字段戳的输入回退到条目 present 戳/标签 present 戳，完全缺失 stamps 时回退最小零戳', () => {
    const base = buildSnapshot({ entries: [fullEntry()], tags: [tag('t1', 'Work')], stamp: S1 })
    const partialEntry = buildSnapshot({
      entries: [fullEntry({ note: 'changed' })],
      tags: [tag('t1', 'Work')],
      stamp: S1,
    })
    delete partialEntry.stamps.entries.e1!.fields.label
    delete partialEntry.stamps.entries.e1!.fields.order
    partialEntry.stamps.entries.e1!.fields.note = SA2
    const partialTagStamps: Partial<StampTable['tags'][string]> = partialEntry.stamps.tags.t1!
    delete partialTagStamps.name
    partialTagStamps.present = SA3
    const r = mergeState(base, partialEntry, buildSnapshot({ entries: [fullEntry()], tags: [tag('t1', 'Work')], stamp: S1 }))
    expect(r.createdConflicts).toEqual([])
    const sts = entryStamps(r.snapshot)
    expect(sts.fields.note).toEqual(SA2)
    // 缺失字段戳回退条目 present（S1），未被另一侧零戳覆盖
    expect(sts.fields.label).toEqual(S1)
    expect(sts.fields.order).toEqual(S1)
    expect(tagStamps(r.snapshot, 't1').name).toEqual(SA3)

    // 完全缺失 stamps 表：不抛异常，回退零戳且结果确定
    const bare = buildSnapshot({ entries: [fullEntry({ note: 'bare' })], stamp: SA2 })
    setBareStamps(bare)
    function setBareStamps(s: SyncSnapshot): void {
      s.stamps = { entries: {}, tags: {} }
    }
    const bareRes = mergeState(null, bare, emptySnap())
    expect(findEntry(bareRes.snapshot)!.note).toBe('bare')
    expect(entryStamps(bareRes.snapshot).present).toEqual({ logicalTime: 0, deviceId: '' })
  })

  it('删/改对撞仅比较语义字段：仅系统字段或 tagIds 顺序差异不复活条目、不记 present RC', () => {
    const baseEntry = fullEntry({ order: 1, createdAt: 100, updatedAt: 200, tagIds: ['t0', 't1'] })
    const tags = [tag('t0', 'T0'), tag('t1', 'T1')]
    const base = buildSnapshot({ entries: [baseEntry], tags, stamp: S1 })
    // 仅系统字段（order/createdAt/updatedAt）与 tagIds 顺序（集合相同）不同，present 戳还更新
    const sysOnly = fullEntry({ order: 99, createdAt: 1, updatedAt: 9999, tagIds: ['t1', 't0'] })
    const present = buildSnapshot({
      entries: [sysOnly],
      tags,
      entryStamps: {
        e1: {
          present: st(9, 'b'),
          fields: {
            order: st(9, 'b'),
            createdAt: st(9, 'b'),
            updatedAt: st(9, 'b'),
            tagIds: st(9, 'b'),
          },
        },
      },
    })
    const deleted = buildSnapshot({ tombstones: [{ kind: 'entry', id: 'e1', stamp: st(2, 'a') }] })
    for (const [left, right] of [[deleted, present], [present, deleted]] as const) {
      const r = mergeState(base, left, right)
      expect(findEntry(r.snapshot, 'e1')).toBeUndefined()
      expect(tombstoneOf(r.snapshot, 'entry', 'e1')!.stamp).toEqual(st(2, 'a'))
      expect(r.createdConflicts).toEqual([])
      expect(r.snapshot.conflicts).toEqual([])
    }

    // 语义字段确有改动（note / tagIds 集合增删/换元素）仍按删/改对撞保留修改方 + present RC
    const semanticVariants: Array<Partial<OtpEntry>> = [
      { note: 'changed' },
      { tagIds: ['t0', 't1', 't2'] },
      { tagIds: ['t0', 't2'] },
    ]
    for (const variant of semanticVariants) {
      const changedSnap = buildSnapshot({
        entries: [fullEntry({ order: 1, createdAt: 100, updatedAt: 200, ...variant })],
        tags,
        entryStamps: { e1: { present: st(9, 'b'), fields: { note: st(9, 'b'), tagIds: st(9, 'b') } } },
      })
      const r = mergeState(base, deleted, changedSnap)
      expect(findEntry(r.snapshot, 'e1')).toBeDefined()
      const c = conflictOf(r, 'present', 'e1')
      expect(c.sides[c.winner]!.value).not.toBeNull()
      expect(tombstoneOf(r.snapshot, 'entry', 'e1')).toBeUndefined()
    }
  })

  it('显式 null 与 undefined 等价缺失：值字段省略 null 输出，冲突侧值统一为 null', () => {
    const base = buildSnapshot({ entries: [fullEntry({ note: 'base-note' })], stamp: S1 })
    const nullEntry = (stamp: Stamp, note: string | null = null): SyncSnapshot =>
      buildSnapshot({
        entries: [{ ...fullEntry(), note } as unknown as OtpEntry],
        entryStamps: { e1: { present: S1, fields: { note: stamp } } },
      })
    const unchanged = buildSnapshot({ entries: [fullEntry()], stamp: S1 })

    // 一方显式移除（null）、另一方未动 → 取移除方，字段省略且保留移除戳
    const r = mergeState(base, nullEntry(SA2), unchanged)
    expect(r.createdConflicts).toEqual([])
    const out = findEntry(r.snapshot)!
    expect('note' in out).toBe(false)
    expect(out.note).toBeUndefined()
    expect(entryStamps(r.snapshot).fields.note).toEqual(SA2)

    // 双方都为 null/undefined 等价缺失 → 字段省略、无冲突
    const r2 = mergeState(
      base,
      nullEntry(SA2),
      buildSnapshot({ entries: [fullEntry({ note: undefined })], stamp: SB2 }),
    )
    expect(r2.createdConflicts).toEqual([])
    expect('note' in findEntry(r2.snapshot)!).toBe(false)

    // 冲突侧：null 与有值不同 → 记录中缺失侧值为 null；null 胜出时结果字段省略
    const withY = buildSnapshot({
      entries: [fullEntry({ note: 'y' })],
      entryStamps: { e1: { present: S1, fields: { note: SB3 } } },
    })
    const r3 = mergeState(base, nullEntry(SA3), withY)
    const c3 = conflictOf(r3, 'note')
    expect(c3.sides.map((x) => x.value)).toEqual([null, 'y'])
    expect(c3.winner).toBe(1)
    expect(findEntry(r3.snapshot)!.note).toBe('y')

    const withZ = buildSnapshot({
      entries: [fullEntry({ note: 'z' })],
      entryStamps: { e1: { present: S1, fields: { note: SA3 } } },
    })
    const r4 = mergeState(base, nullEntry(SB3), withZ)
    expect(conflictOf(r4, 'note').winner).toBe(1)
    expect('note' in findEntry(r4.snapshot)!).toBe(false)

    // 标签 name 显式 null 同样省略
    const nullTagA = buildSnapshot({ tags: [{ id: 't1', name: null } as unknown as Tag], stamp: SA2 })
    const nullTagB = buildSnapshot({ tags: [{ id: 't1', name: null } as unknown as Tag], stamp: SB3 })
    const tr = mergeState(null, nullTagA, nullTagB)
    expect('name' in findTag(tr.snapshot, 't1')!).toBe(false)

    // 单侧保留路径同样省略 null 字段
    const singleEntry = buildSnapshot({ entries: [{ ...fullEntry(), note: null, pin: null } as unknown as OtpEntry], stamp: SA2 })
    const singleRes = mergeState(null, singleEntry, emptySnap())
    const singleOut = findEntry(singleRes.snapshot)!
    expect('note' in singleOut).toBe(false)
    expect('pin' in singleOut).toBe(false)
    const singleTag = buildSnapshot({ tags: [{ id: 't1', name: null } as unknown as Tag], stamp: SA2 })
    const singleTagRes = mergeState(null, singleTag, emptySnap())
    expect('name' in findTag(singleTagRes.snapshot, 't1')!).toBe(false)
  })

  it('order 缺省/非有限（undefined/NaN）时输出有限数值且排序确定', () => {
    const badA = entry({ uuid: 'b', order: Number.NaN })
    const badB = { ...entry({ uuid: 'a' }), order: undefined } as unknown as OtpEntry
    const ok = entry({ uuid: 'c', order: 5 })
    const a = buildSnapshot({ entries: [badA, ok], stamp: SA2 })
    const b = buildSnapshot({ entries: [badB], stamp: SB2 })
    const r = mergeState(null, a, b)
    for (const e of r.snapshot.vault.entries) expect(Number.isFinite(e.order)).toBe(true)
    expect(r.snapshot.vault.entries.map((e) => e.uuid)).toEqual(['a', 'b', 'c'])
    expect(findEntry(r.snapshot, 'a')!.order).toBe(0)
    expect(findEntry(r.snapshot, 'b')!.order).toBe(0)

    // 双方同 id 但 order 均为非有限：有限化后按戳/数值 tie，不产生 NaN/undefined
    const r2 = mergeState(
      emptySnap(),
      buildSnapshot({ entries: [entry({ uuid: 'x', order: Number.NaN })], stamp: SA2 }),
      buildSnapshot({
        entries: [{ ...entry({ uuid: 'x' }), order: Number.POSITIVE_INFINITY } as unknown as OtpEntry],
        stamp: SB2,
      }),
    )
    const merged = findEntry(r2.snapshot, 'x')!
    expect(merged.order).toBe(0)
    expect(Number.isFinite(merged.order)).toBe(true)
    expect(r2.createdConflicts).toEqual([])
  })

  it('畸形标签缺 name 不抛异常且输出不保留 undefined 键', () => {
    const badTag = { id: 't1' } as unknown as Tag
    const a = buildSnapshot({ tags: [badTag], stamp: SA2 })
    const b = buildSnapshot({ tags: [badTag], stamp: SB3 })
    const r = mergeState(null, a, b)
    const out = findTag(r.snapshot, 't1')!
    expect('name' in out).toBe(false)
    expect(r.createdConflicts).toEqual([])
  })

  it('resolvedStamp 为 null 的已解决冲突在裁剪时视为最旧且同为空时按 id 排序', () => {
    const list: ConflictRecord[] = [
      makeConflict({ id: 'n1', field: 'nf1', resolved: true, resolvedStamp: null }),
      makeConflict({ id: 'n2', field: 'nf2', resolved: true, resolvedStamp: null }),
    ]
    for (let i = 1; i <= 100; i++) {
      list.push(
        makeConflict({ id: `s${String(i).padStart(3, '0')}`, field: 'f', resolved: true, resolvedStamp: st(i, 'a') }),
      )
    }
    const r = mergeState(
      null,
      buildSnapshot({ conflicts: list }),
      emptySnap(),
    )
    const kept = new Set(r.snapshot.conflicts.map((c) => c.id))
    expect(kept.has('n1')).toBe(false)
    expect(kept.has('n2')).toBe(false)
    expect(kept.has('s001')).toBe(true)
    expect(kept.has('s100')).toBe(true)
    expect(r.snapshot.conflicts).toHaveLength(100)

    // 输入数组逆序（已解决记录排在 null 之前）时裁剪结果一致
    const rRev = mergeState(null, buildSnapshot({ conflicts: [...list].reverse() }), emptySnap())
    expectSnapshotsEquivalent(r.snapshot, rRev.snapshot)
    expect(rRev.snapshot.conflicts.map((c) => c.id)).toEqual(r.snapshot.conflicts.map((c) => c.id))
  })
})

describe('A-09 / INV-9 合并纯函数性质', () => {
  function mulberry32(seed: number): () => number {
    let a = seed >>> 0
    return () => {
      a = (a + 0x6d2b79f5) >>> 0
      let t = a
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }

  function randomCase(rand: () => number): { base: SyncSnapshot; a: SyncSnapshot; b: SyncSnapshot } {
    const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!
    const int = (n: number): number => Math.floor(rand() * n)
    const devices = ['a', 'b', 'c']
    const randStamp = (): Stamp => st(1 + int(3), pick(devices))

    const makeSide = (): SyncSnapshot => {
      const idPool = ['e0', 'e1', 'e2']
      const entries: OtpEntry[] = []
      for (const id of idPool) {
        if (rand() < 0.6) {
          const fields: Record<string, unknown> = {}
          const chosen = 1 + int(3)
          for (let i = 0; i < chosen; i++) {
            const key = pick(ENTRY_SEMANTIC_FIELDS)
            if (key === 'type') fields[key] = pick(['totp', 'hotp'])
            else if (key === 'issuer') fields[key] = pick(['GitHub', 'GitLab'])
            else if (key === 'label') fields[key] = pick(['alice', 'bob'])
            else if (key === 'secret') fields[key] = pick(['SEC1', 'SEC2'])
            else if (key === 'algorithm') fields[key] = pick(['SHA1', 'SHA256'])
            else if (key === 'digits') fields[key] = pick([6, 8])
            else if (key === 'period') fields[key] = pick([30, 60])
            else if (key === 'counter') fields[key] = pick([1, 2])
            else if (key === 'note') fields[key] = pick(['n1', 'n2'])
            else if (key === 'icon') fields[key] = { kind: 'builtin', id: pick(['github', 'gitlab']) }
            else if (key === 'matchRules') fields[key] = [{ strategy: 'host', pattern: pick(['a.com', 'b.com']) }]
            else if (key === 'tagIds') fields[key] = rand() < 0.5 ? ['t0'] : ['t0', 't1']
            else if (key === 'pinned') fields[key] = rand() < 0.5
            else if (key === 'pin') fields[key] = pick(['1111', '2222'])
          }
          const e = entry({
            uuid: id,
            order: int(3),
            createdAt: 100 + int(3),
            ...(rand() < 0.8 ? { updatedAt: 200 + int(5) } : {}),
            ...fields,
          })
          entries.push(e)
        }
      }
      entries.sort((x, y) => x.order - y.order || (x.uuid < y.uuid ? -1 : x.uuid > y.uuid ? 1 : 0))
      const tags: Tag[] = []
      for (const id of ['t0', 't1']) {
        if (rand() < 0.6) tags.push(tag(id, pick(['T0', 'T1', 'Work'])))
      }
      tags.sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))

      const entryStamps: Record<string, StampOverride> = {}
      for (const e of entries) {
        const fields: Partial<Record<EntryStampField, Stamp>> = {}
        for (const f of ENTRY_FIELDS_ALL) {
          if ((e as unknown as Record<string, unknown>)[f] !== undefined) fields[f] = randStamp()
        }
        entryStamps[e.uuid] = { present: randStamp(), fields }
      }
      const tagStamps: Record<string, { present: Stamp; name: Stamp }> = {}
      for (const t of tags) tagStamps[t.id] = { present: randStamp(), name: randStamp() }

      const tombstones: Tombstone[] = []
      for (const id of ['e0', 'e1', 'e2']) {
        if (!entries.some((e) => e.uuid === id) && rand() < 0.3) {
          tombstones.push({ kind: 'entry', id, stamp: randStamp() })
        }
      }
      for (const id of ['t0', 't1']) {
        if (!tags.some((t) => t.id === id) && rand() < 0.3) {
          tombstones.push({ kind: 'tag', id, stamp: randStamp() })
        }
      }
      tombstones.sort((x, y) => (x.kind < y.kind ? -1 : x.kind > y.kind ? 1 : x.id < y.id ? -1 : x.id > y.id ? 1 : 0))

      const conflicts: ConflictRecord[] = []
      if (rand() < 0.25) {
        const resolved = rand() < 0.5
        conflicts.push(
          makeConflict({
            id: `rc-${pick(['x', 'y', 'z'])}`,
            field: pick(['note', 'label']),
            resolved,
            resolvedStamp: resolved ? randStamp() : null,
          }),
        )
      }
      return buildSnapshot({
        entries,
        tags,
        updatedAt: int(5),
        rev: int(5),
        entryStamps,
        tagStamps,
        tombstones,
        conflicts,
      })
    }

    return { base: makeSide(), a: makeSide(), b: makeSide() }
  }

  it('固定种子随机状态：幂等、对称、不修改入参、不抛异常', () => {
    const rand = mulberry32(0x5eed1234)
    for (let i = 0; i < 1000; i++) {
      const { base, a, b } = randomCase(rand)
      const frozenBase = deepFreeze(cl(base))
      const frozenA = deepFreeze(cl(a))
      const frozenB = deepFreeze(cl(b))

      // 幂等：merge(base, x, x) 规范化等于 x
      const x = frozenA
      const idem = mergeState(frozenBase, x, x)
      expect(idem.createdConflicts).toEqual([])
      expect(canonicalJson(stripVaultRev(idem.snapshot.vault))).toBe(canonicalJson(stripVaultRev(x.vault)))
      expect(canonicalMeta(idem.snapshot)).toBe(canonicalMeta(x))
      expect(canonicalJson(idem.snapshot.conflicts)).toBe(canonicalJson(x.conflicts))

      // 对称：merge(base, a, b) 与 merge(base, b, a) 规范化等价（含冲突 id/winner/stamps）
      const r1 = mergeState(frozenBase, frozenA, frozenB)
      const r2 = mergeState(frozenBase, frozenB, frozenA)
      expectSnapshotsEquivalent(r1.snapshot, r2.snapshot)
      expect(canonicalJson(r1.createdConflicts)).toBe(canonicalJson(r2.createdConflicts))
      expect(r1.degraded).toBe(false)
      expect(r2.degraded).toBe(false)

      // base=null 降级同样满足幂等、对称
      if (i % 4 === 0) {
        const d1 = mergeState(null, frozenA, frozenB)
        const d2 = mergeState(null, frozenB, frozenA)
        expect(d1.degraded).toBe(true)
        expect(canonicalJson(stripVaultRev(d1.snapshot.vault))).toBe(canonicalJson(stripVaultRev(d2.snapshot.vault)))
        expect(canonicalMeta(d1.snapshot)).toBe(canonicalMeta(d2.snapshot))
        expect(canonicalJson(d1.createdConflicts)).toBe(canonicalJson(d2.createdConflicts))
        const idemNull = mergeState(null, frozenA, frozenA)
        expect(canonicalJson(stripVaultRev(idemNull.snapshot.vault))).toBe(canonicalJson(stripVaultRev(frozenA.vault)))
        expect(canonicalMeta(idemNull.snapshot)).toBe(canonicalMeta(frozenA))
      }

      // 入参保持未被修改
      expect(frozenBase).toEqual(cl(base))
      expect(frozenA).toEqual(cl(a))
      expect(frozenB).toEqual(cl(b))
    }
  })

  it('多头折叠（引擎按修订 id 排序口径）：无冲突场景下不同折叠顺序 vault/meta 规范化结果一致', () => {
    // Ruling A-09：mergeState 只承诺二元对称；多头由引擎按修订 id 排序折叠，不承诺任意排列含冲突时
    // 冲突集相同。本用例验证无冲突多头在任意折叠顺序下 vault/meta 等价（冲突集顺序由引擎排序固定）。
    const base = buildSnapshot({ entries: [entry({ uuid: 'x', order: 1 })], stamp: S1 })
    const h1 = buildSnapshot({
      entries: [entry({ uuid: 'x', order: 1, note: 'from-h1' })],
      entryStamps: { x: { present: S1, fields: { note: SA2 } } },
    })
    const h2 = buildSnapshot({
      entries: [entry({ uuid: 'x', order: 1, issuer: 'GitLab' })],
      entryStamps: { x: { present: S1, fields: { issuer: SB2 } } },
    })
    const h3 = buildSnapshot({
      entries: [entry({ uuid: 'x', order: 1 }), entry({ uuid: 'y', order: 2 })],
      stamp: S1,
      entryStamps: { y: { all: st(3, 'c') } },
    })
    const fold = (order: SyncSnapshot[]): SyncSnapshot => {
      let acc = order[0]!
      for (let i = 1; i < order.length; i++) {
        acc = mergeState(base, acc, order[i]!).snapshot
      }
      return acc
    }
    const perms: SyncSnapshot[][] = [
      [h1, h2, h3],
      [h1, h3, h2],
      [h2, h1, h3],
      [h2, h3, h1],
      [h3, h1, h2],
      [h3, h2, h1],
    ]
    const results = perms.map((p) => fold(p))
    for (const r of results) {
      expectSnapshotsEquivalent(r, results[0]!)
      expect(r.vault.entries.map((e) => e.uuid)).toEqual(['x', 'y'])
      expect(findEntry(r, 'x')!.note).toBe('from-h1')
      expect(findEntry(r, 'x')!.issuer).toBe('GitLab')
    }
  })
})
