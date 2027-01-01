// packages/core/test/versionedSync/localCommit.test.ts
// Task 3：docMeta / isDirty / buildLocalDoc（B-01..B-08 / J-01 / J-02 纯函数侧）
import { describe, expect, it } from 'vitest'
import { clone, conflict, deepFreeze, entry, st, tag, vault } from './helpers/task3Fixtures'
import { canonicalJson } from '../../src/cloud/canonical'
import type { OtpEntry, Vault } from '../../src/model'
import {
  ENTRY_SEMANTIC_FIELDS,
  type ConflictRecord,
  type EntryStampField,
  type RevisionDoc,
  type Stamp,
  type SyncMetaState,
  type Tombstone,
} from '../../src/sync/versioned/types'
import { canonicalMeta, emptyMeta, stripVaultRev } from '../../src/sync/versioned/stamps'
import { docToSnapshot, mergeState } from '../../src/sync/versioned/mergeState'
import { buildLocalDoc, docMeta, isDirty } from '../../src/sync/versioned/localCommit'

const ENTRY_STAMP_FIELDS: EntryStampField[] = [...ENTRY_SEMANTIC_FIELDS, 'order', 'createdAt', 'updatedAt']

function presentFieldNames(e: OtpEntry): string[] {
  return ENTRY_STAMP_FIELDS.filter((f) => (e as unknown as Record<string, unknown>)[f] !== undefined).sort()
}

function rootDoc(overrides: {
  vault?: Vault
  workingMeta?: SyncMetaState
  id?: string
  createdAt?: number
  deviceId?: string
} = {}): RevisionDoc {
  return buildLocalDoc({
    id: overrides.id ?? 'r1',
    createdAt: overrides.createdAt ?? 111,
    deviceId: overrides.deviceId ?? 'dev-a',
    headDoc: null,
    workingMeta: overrides.workingMeta ?? emptyMeta(),
    vault: overrides.vault ?? vault(),
  })
}

describe('docMeta', () => {
  it('从 RevisionDoc 投影出元数据并深拷贝，不共享引用', () => {
    const c = conflict({ id: 'c1', resolved: true, resolvedStamp: st(3, 'dev-r') })
    const doc: RevisionDoc = {
      format: 1,
      id: 'r1',
      parents: [],
      deviceId: 'dev-a',
      generation: 1,
      logicalTime: 1,
      createdAt: 1,
      vault: vault([entry()], [tag('t1', 'Work')]),
      tombstones: [{ kind: 'entry', id: 'gone', stamp: st(1, 'dev-a') }],
      conflicts: [c],
      stamps: {
        entries: { e1: { present: st(1, 'dev-a'), fields: { label: st(1, 'dev-a') } } },
        tags: { t1: { present: st(1, 'dev-a'), name: st(1, 'dev-a') } },
      },
    }
    const frozen = deepFreeze(clone(doc))
    const meta = docMeta(frozen)
    expect(Object.keys(meta).sort()).toEqual(['conflicts', 'stamps', 'tombstones'])
    expect(meta).toEqual({
      tombstones: doc.tombstones,
      conflicts: doc.conflicts,
      stamps: doc.stamps,
    })
    expect(meta).not.toBe(frozen)
    expect(meta.tombstones).not.toBe(frozen.tombstones)
    expect(meta.tombstones[0]).not.toBe(frozen.tombstones[0])
    expect(meta.tombstones[0]!.stamp).not.toBe(frozen.tombstones[0]!.stamp)
    expect(meta.conflicts).not.toBe(frozen.conflicts)
    expect(meta.conflicts[0]).not.toBe(frozen.conflicts[0])
    expect(meta.conflicts[0]!.sides).not.toBe(frozen.conflicts[0]!.sides)
    expect(meta.conflicts[0]!.sides[0]!.stamp).not.toBe(frozen.conflicts[0]!.sides[0]!.stamp)
    expect(meta.conflicts[0]!.resolvedStamp).not.toBe(frozen.conflicts[0]!.resolvedStamp)
    expect(meta.stamps).not.toBe(frozen.stamps)
    expect(meta.stamps.entries['e1']).not.toBe(frozen.stamps.entries['e1'])
    expect(meta.stamps.entries['e1']!.fields.label).not.toBe(frozen.stamps.entries['e1']!.fields.label)
    expect(meta.stamps.tags['t1']).not.toBe(frozen.stamps.tags['t1'])
    // 投影结果与 docToSnapshot 的元数据部分规范化等价
    expect(canonicalMeta(meta)).toBe(canonicalMeta(docToSnapshot(frozen)))
  })
})

describe('isDirty（B-04 / B-05 / B-07 / I-03 / J-01 / J-02）', () => {
  const baseVault = vault(
    [entry({ uuid: 'e1', note: 'n1' }), entry({ uuid: 'e2', order: 2 })],
    [tag('t1', 'Work')],
    1000,
  )

  it('headDoc 为 null：仅空 vault + 空元数据为干净，其余组合均脏', () => {
    const emptyVault = vault([], [], 0)
    expect(isDirty(null, emptyMeta(), emptyVault)).toBe(false)
    // 空 vault 的系统字段/rev 不影响“空”判定
    expect(isDirty(null, emptyMeta(), vault([], [], 123, 9))).toBe(false)
    expect(isDirty(null, { ...emptyMeta(), stamps: {} } as unknown as SyncMetaState, emptyVault)).toBe(false)

    expect(isDirty(null, emptyMeta(), vault([entry()], [], 0))).toBe(true)
    expect(isDirty(null, emptyMeta(), vault([], [tag('t1', 'T')], 0))).toBe(true)

    const tomb: Tombstone = { kind: 'entry', id: 'x', stamp: st(1) }
    expect(isDirty(null, { ...emptyMeta(), tombstones: [tomb] }, emptyVault)).toBe(true)
    expect(isDirty(null, { ...emptyMeta(), conflicts: [conflict({ id: 'c1' })] }, emptyVault)).toBe(true)
    expect(
      isDirty(
        null,
        {
          ...emptyMeta(),
          stamps: { entries: { e1: { present: st(1), fields: {} } }, tags: {} },
        },
        emptyVault,
      ),
    ).toBe(true)
  })

  it('headDoc 存在且 vault/元数据规范化一致时为干净', () => {
    const head = rootDoc({ vault: baseVault })
    const meta = docMeta(head)
    expect(isDirty(head, meta, clone(head.vault))).toBe(false)
    // 重排对象键序仍干净
    const reordered = {
      updatedAt: head.vault.updatedAt,
      tags: head.vault.tags,
      entries: head.vault.entries,
      version: 2,
    } as Vault
    expect(isDirty(head, meta, reordered)).toBe(false)
    // 墓碑/冲突数组顺序与元数据对象键序变化仍干净
    const shuffledMeta: SyncMetaState = {
      stamps: {
        tags: clone(meta.stamps.tags),
        entries: clone(meta.stamps.entries),
      },
      conflicts: [...clone(meta.conflicts)].reverse(),
      tombstones: [...clone(meta.tombstones)].reverse(),
    }
    expect(isDirty(head, shuffledMeta, head.vault)).toBe(false)
  })

  it('仅顶层 rev 水位变化（B-05b）或 JSON 键序重排（B-05a）不脏', () => {
    const head = rootDoc({ vault: baseVault })
    const meta = docMeta(head)
    const withRev = clone(head.vault)
    withRev.rev = 42
    expect(isDirty(head, meta, withRev)).toBe(false)
    const withoutRevHead: RevisionDoc = { ...head, vault: { ...clone(head.vault), rev: 3 } }
    expect(isDirty(withoutRevHead, meta, clone(head.vault))).toBe(false)
  })

  it('vault 内容变化或元数据变化（含仅 resolved 变化）任意一项即脏', () => {
    const head = rootDoc({ vault: baseVault })
    const meta = docMeta(head)

    const changedVault = clone(head.vault)
    changedVault.entries[0]!.note = 'changed'
    expect(isDirty(head, meta, changedVault)).toBe(true)

    const updatedAtVault = clone(head.vault)
    updatedAtVault.updatedAt = 9999
    expect(isDirty(head, meta, updatedAtVault)).toBe(true)

    const metaTomb: SyncMetaState = {
      ...clone(meta),
      tombstones: [{ kind: 'entry', id: 'z', stamp: st(9) }],
    }
    expect(isDirty(head, metaTomb, clone(head.vault))).toBe(true)

    const metaStamp: SyncMetaState = clone(meta)
    metaStamp.stamps.entries['e1']!.fields.note = st(9)
    expect(isDirty(head, metaStamp, clone(head.vault))).toBe(true)
  })

  it('仅解决冲突元数据变化（字段值未变）仍判脏（B-04 / I-03）', () => {
    const c = conflict({ id: 'c1', targetId: 'e1', field: 'note' })
    const head: RevisionDoc = { ...rootDoc({ vault: baseVault }), conflicts: [c] }
    const resolved: ConflictRecord = { ...clone(c), resolved: true, resolvedStamp: st(5, 'dev-a') }
    const workingMeta: SyncMetaState = { ...docMeta(head), conflicts: [resolved] }
    // 仅 resolved/resolvedStamp 改变，vault 与 head 完全一致
    expect(isDirty(head, workingMeta, clone(head.vault))).toBe(true)
    // 未解决副本与 head 一致则干净
    expect(isDirty(head, docMeta(head), clone(head.vault))).toBe(false)
    // resolved 但 vault 不同当然也脏
    const changedVault = clone(head.vault)
    changedVault.updatedAt = 2000
    expect(isDirty(head, workingMeta, changedVault)).toBe(true)
  })

  it('J-01/J-02：应用远端头后以 headDoc 为基线无回声且系统字段规范化不脏', () => {
    const remoteHead: RevisionDoc = {
      ...rootDoc({ vault: baseVault, id: 'remote-r1', deviceId: 'remote-dev' }),
      vault: stripVaultRev(baseVault),
    }
    // 应用同步结果：vault 可能带本端 rev 水位、键序不同、系统字段按规则刷新但内容一致
    const appliedVault = clone(remoteHead.vault)
    appliedVault.rev = 12
    const appliedMeta: SyncMetaState = {
      ...docMeta(remoteHead),
      tombstones: [...docMeta(remoteHead).tombstones],
      conflicts: [...docMeta(remoteHead).conflicts],
    }
    expect(isDirty(remoteHead, appliedMeta, appliedVault)).toBe(false)
    // 下一轮构建出的 head 与工作区规范化对齐
    const next = buildLocalDoc({
      id: 'r2',
      createdAt: 222,
      deviceId: 'local-dev',
      headDoc: remoteHead,
      workingMeta: appliedMeta,
      vault: appliedVault,
    })
    expect(isDirty(remoteHead, docMeta(next), next.vault)).toBe(false)
    expect(canonicalJson(stripVaultRev(next.vault))).toBe(canonicalJson(remoteHead.vault))
  })

  it('J-02：order 与条目 updatedAt 系统字段差异判脏，构建对齐 headDoc 后恢复干净', () => {
    const head = rootDoc({ vault: baseVault })
    const meta = docMeta(head)

    const orderChanged = clone(head.vault)
    orderChanged.entries[0]!.order = 9
    expect(isDirty(head, meta, orderChanged)).toBe(true)
    const afterOrder = buildLocalDoc({
      id: 'r2',
      createdAt: 0,
      deviceId: 'dev-a',
      headDoc: head,
      workingMeta: meta,
      vault: orderChanged,
    })
    expect(afterOrder.stamps.entries['e1']!.fields.order).toEqual(st(2, 'dev-a'))
    expect(afterOrder.stamps.entries['e1']!.fields.note).toEqual(st(1, 'dev-a'))
    expect(afterOrder.stamps.entries['e2']!.fields.order).toEqual(st(1, 'dev-a'))
    const alignedOrderVault = clone(afterOrder.vault)
    alignedOrderVault.rev = 77
    expect(isDirty(afterOrder, docMeta(afterOrder), alignedOrderVault)).toBe(false)

    const updatedAtChanged = clone(head.vault)
    updatedAtChanged.entries[0]!.updatedAt = 999
    expect(isDirty(head, meta, updatedAtChanged)).toBe(true)
    const afterUpdatedAt = buildLocalDoc({
      id: 'r3',
      createdAt: 0,
      deviceId: 'dev-a',
      headDoc: head,
      workingMeta: meta,
      vault: updatedAtChanged,
    })
    expect(afterUpdatedAt.stamps.entries['e1']!.fields.updatedAt).toEqual(st(2, 'dev-a'))
    expect(afterUpdatedAt.stamps.entries['e1']!.fields.order).toEqual(st(1, 'dev-a'))
    const alignedUpdatedVault = clone(afterUpdatedAt.vault)
    alignedUpdatedVault.rev = 88
    expect(isDirty(afterUpdatedAt, docMeta(afterUpdatedAt), alignedUpdatedVault)).toBe(false)
  })
})

describe('buildLocalDoc：无 headDoc 根修订（B-01 / B-07）', () => {
  it('生成 generation=1/logicalTime=1 根修订，全量以提交戳初始化并排序去 rev', () => {
    const e1 = entry({
      uuid: 'e1',
      counter: 7,
      note: 'hello',
      icon: { kind: 'builtin', id: 'github' },
      matchRules: [{ strategy: 'host', pattern: 'github.com' }],
      pinned: true,
      pin: '1234',
      tagIds: ['t1'],
      order: 2,
      createdAt: 50,
      updatedAt: 60,
    })
    const e2 = entry({
      uuid: 'e2',
      tagIds: [],
      order: 1,
      createdAt: 70,
      updatedAt: 80,
      note: undefined,
      counter: undefined,
    })
    // 去掉 undefined 键，贴近真实 JSON 形态
    delete (e2 as unknown as Record<string, unknown>).note
    delete (e2 as unknown as Record<string, unknown>).counter
    const v = deepFreeze(
      vault([e2, e1], [tag('t2', 'Personal'), tag('t1', 'Work')], 300, 9),
    )
    const workingMeta = deepFreeze(emptyMeta())
    const doc = buildLocalDoc({
      id: 'root-1',
      createdAt: 777,
      deviceId: 'dev-a',
      headDoc: null,
      workingMeta,
      vault: v,
    })
    const commit = st(1, 'dev-a')

    expect(doc.format).toBe(1)
    expect(doc.id).toBe('root-1')
    expect(doc.parents).toEqual([])
    expect(doc.deviceId).toBe('dev-a')
    expect(doc.generation).toBe(1)
    expect(doc.logicalTime).toBe(1)
    expect(doc.createdAt).toBe(777)
    expect('rev' in doc.vault).toBe(false)
    expect(v.rev).toBe(9)
    expect(doc.vault.updatedAt).toBe(300)
    expect(doc.vault.entries.map((e) => e.uuid)).toEqual(['e2', 'e1'])
    expect(doc.vault.tags.map((t) => t.id)).toEqual(['t1', 't2'])
    expect(doc.vault.entries).toEqual(v.entries)
    expect(doc.vault.tags).toEqual([tag('t1', 'Work'), tag('t2', 'Personal')])
    expect(doc.tombstones).toEqual([])
    expect(doc.conflicts).toEqual([])

    // e1 所有存在字段 + present 均为提交戳
    expect(Object.keys(doc.stamps.entries['e1']!.fields).sort()).toEqual(presentFieldNames(e1))
    for (const f of presentFieldNames(e1) as EntryStampField[]) {
      expect(doc.stamps.entries['e1']!.fields[f]).toEqual(commit)
    }
    expect(doc.stamps.entries['e1']!.present).toEqual(commit)
    // e2 缺省可选字段不写 stamp
    expect(Object.keys(doc.stamps.entries['e2']!.fields).sort()).toEqual(presentFieldNames(e2))
    expect(doc.stamps.entries['e2']!.fields.counter).toBeUndefined()
    expect(doc.stamps.entries['e2']!.fields.note).toBeUndefined()
    expect(doc.stamps.entries['e2']!.fields.updatedAt).toEqual(commit)
    expect(doc.stamps.tags['t1']).toEqual({ present: commit, name: commit })
    expect(doc.stamps.tags['t2']).toEqual({ present: commit, name: commit })
    // 输入未被修改、输出不共享引用
    expect(workingMeta).toEqual(emptyMeta())
    expect(doc.vault).not.toBe(v)
    expect(doc.vault.entries[0]).not.toBe(v.entries[0])
    expect(doc.stamps.entries['e1']!.present).not.toBe(commit)
  })

  it('保留 workingMeta 的既有 stamps（缺失项以提交戳补齐）、墓碑与冲突', () => {
    const e1 = entry({ uuid: 'e1', label: 'l', issuer: 'i' })
    const t1 = tag('t1', 'Work')
    const v = vault([e1], [t1], 500)
    const old: Stamp = st(7, 'old-dev')
    const c1 = conflict({ id: 'c-b', resolved: false })
    const c2 = conflict({ id: 'c-a', resolved: true, resolvedStamp: st(8, 'res') })
    const tombGone: Tombstone = { kind: 'entry', id: 'gone', stamp: old }
    const workingMeta: SyncMetaState = deepFreeze({
      tombstones: [tombGone],
      conflicts: [c1, c2],
      stamps: {
        entries: {
          e1: { present: old, fields: { label: old } },
          orphan: { present: old, fields: { note: old } },
        },
        tags: {},
      },
    })
    const doc = buildLocalDoc({
      id: 'root-2',
      createdAt: 1,
      deviceId: 'dev-a',
      headDoc: null,
      workingMeta,
      vault: v,
    })
    const commit = st(1, 'dev-a')
    expect(doc.stamps.entries['e1']!.present).toEqual(old)
    expect(doc.stamps.entries['e1']!.fields.label).toEqual(old)
    expect(doc.stamps.entries['e1']!.fields.issuer).toEqual(commit)
    expect(doc.stamps.entries['e1']!.fields.order).toEqual(commit)
    expect(doc.stamps.entries['orphan']).toEqual({ present: old, fields: { note: old } })
    expect(doc.stamps.tags['t1']).toEqual({ present: commit, name: commit })
    expect(doc.tombstones).toEqual([tombGone])
    expect(doc.conflicts.map((c) => c.id)).toEqual(['c-a', 'c-b'])
    expect(doc.conflicts.find((c) => c.id === 'c-a')!.resolved).toBe(true)
    expect(doc.conflicts.find((c) => c.id === 'c-a')!.resolvedStamp).toEqual(st(8, 'res'))
    expect(doc.conflicts[0]).not.toBe(c2)
    expect(doc.conflicts[0]!.resolvedStamp).not.toBe(c2.resolvedStamp)
  })

  it('复用 workingMeta 中已存在的条目/标签 stamp，仅补齐缺失字段', () => {
    const old: Stamp = st(9, 'previous')
    const workingMeta: SyncMetaState = {
      tombstones: [],
      conflicts: [],
      stamps: {
        entries: { e1: { present: old, fields: { label: old } } },
        tags: { t1: { present: old, name: old } },
      },
    }
    const doc = buildLocalDoc({
      id: 'r',
      createdAt: 0,
      deviceId: 'dev-a',
      headDoc: null,
      workingMeta,
      vault: vault([entry({ uuid: 'e1' })], [tag('t1', 'T')]),
    })
    expect(doc.stamps.entries['e1']!.present).toEqual(old)
    expect(doc.stamps.entries['e1']!.fields.label).toEqual(old)
    expect(doc.stamps.entries['e1']!.fields.secret).toEqual(st(1, 'dev-a'))
    expect(doc.stamps.tags['t1']).toEqual({ present: old, name: old })
  })

  it('present 实体已有墓碑时移除墓碑并以提交戳重盖 present 与全部存在字段', () => {
    const e1 = entry({ uuid: 'e1', label: 'new' })
    const workingMeta: SyncMetaState = {
      tombstones: [
        { kind: 'entry', id: 'e1', stamp: st(3, 'old') },
        { kind: 'tag', id: 't1', stamp: st(3, 'old') },
        { kind: 'entry', id: 'gone', stamp: st(2, 'old') },
      ],
      conflicts: [],
      stamps: {
        entries: { e1: { present: st(3, 'old'), fields: { label: st(3, 'old'), note: st(3, 'old') } } },
        tags: { t1: { present: st(3, 'old'), name: st(3, 'old') } },
      },
    }
    const doc = buildLocalDoc({
      id: 'r',
      createdAt: 0,
      deviceId: 'dev-a',
      headDoc: null,
      workingMeta,
      vault: vault([e1], [tag('t1', 'T')]),
    })
    const commit = st(1, 'dev-a')
    expect(doc.tombstones).toEqual([{ kind: 'entry', id: 'gone', stamp: st(2, 'old') }])
    expect(doc.stamps.entries['e1']).toEqual({
      present: commit,
      fields: Object.fromEntries(presentFieldNames(e1).map((f) => [f, commit])),
    })
    expect(doc.stamps.entries['e1']!.fields.note).toBeUndefined()
    expect(doc.stamps.tags['t1']).toEqual({ present: commit, name: commit })
  })

  it('空 vault 仍可构建根文档，输出确定排序', () => {
    const doc = buildLocalDoc({
      id: 'r',
      createdAt: 5,
      deviceId: 'd',
      headDoc: null,
      workingMeta: emptyMeta(),
      vault: vault([], [], 0),
    })
    expect(doc.vault).toEqual({ version: 2, entries: [], tags: [], updatedAt: 0 })
    expect(doc.stamps).toEqual({ entries: {}, tags: {} })
    expect(doc.tombstones).toEqual([])
    expect(doc.conflicts).toEqual([])
  })
})

describe('buildLocalDoc：以 headDoc 为父的增量提交（B-03 / B-06 / I-02 / I-03）', () => {
  const baseEntries = [
    entry({ uuid: 'e1', note: 'old', tagIds: ['t1'], order: 1, createdAt: 100, updatedAt: 200 }),
    entry({ uuid: 'e2', note: undefined, order: 2, createdAt: 110, updatedAt: 210 }),
  ]
  delete (baseEntries[1] as unknown as Record<string, unknown>).note
  const baseTags = [tag('t1', 'Work'), tag('t2', 'Personal')]
  const baseVault = vault(baseEntries, baseTags, 1000)

  function seedHead(): RevisionDoc {
    return rootDoc({ vault: clone(baseVault), id: 'r1', createdAt: 111, deviceId: 'dev-a' })
  }

  it('只为新增条目/变化字段写入提交戳，未变字段沿用父戳', () => {
    const head = seedHead()
    expect(head.generation).toBe(1)
    expect(head.logicalTime).toBe(1)
    const working = clone(baseVault)
    working.updatedAt = 2000
    working.rev = 9
    // e1: 改 note/updatedAt；其余不变
    working.entries[0]!.note = 'new'
    working.entries[0]!.updatedAt = 300
    // e2 不变；新增 e3
    const e3 = entry({
      uuid: 'e3',
      label: 'bob',
      tagIds: ['t3'],
      order: 3,
      createdAt: 400,
      updatedAt: 450,
      note: 'n3',
    })
    working.entries.push(e3)
    // t1 改名，t2 不变，新增 t3
    working.tags[0]!.name = 'Work Renamed'
    working.tags.push(tag('t3', 'New'))

    const workingMeta: SyncMetaState = {
      ...docMeta(head),
      conflicts: [
        conflict({ id: 'c-old', resolved: true, resolvedStamp: st(1, 'dev-a') }),
        conflict({ id: 'c-new', resolved: false }),
      ],
    }
    const frozenWorking = deepFreeze(clone(working))
    const frozenMeta = deepFreeze(clone(workingMeta))
    const doc = buildLocalDoc({
      id: 'r2',
      createdAt: 222,
      deviceId: 'dev-b',
      headDoc: deepFreeze(clone(head)),
      workingMeta: frozenMeta,
      vault: frozenWorking,
    })
    const commit = st(2, 'dev-b')
    const old = st(1, 'dev-a')

    expect(doc.id).toBe('r2')
    expect(doc.parents).toEqual(['r1'])
    expect(doc.deviceId).toBe('dev-b')
    expect(doc.generation).toBe(2)
    expect(doc.logicalTime).toBe(2)
    expect(doc.createdAt).toBe(222)
    expect('rev' in doc.vault).toBe(false)
    expect(doc.vault.updatedAt).toBe(2000)
    expect(doc.vault.entries.map((e) => e.uuid)).toEqual(['e1', 'e2', 'e3'])
    expect(doc.vault.tags.map((t) => t.id)).toEqual(['t1', 't2', 't3'])

    // e1 仅 note/updatedAt 更新戳，present 与其余字段沿用父戳
    expect(doc.stamps.entries['e1']!.present).toEqual(old)
    expect(doc.stamps.entries['e1']!.fields.note).toEqual(commit)
    expect(doc.stamps.entries['e1']!.fields.updatedAt).toEqual(commit)
    for (const f of presentFieldNames(working.entries[0]!)) {
      if (f === 'note' || f === 'updatedAt') continue
      expect(doc.stamps.entries['e1']!.fields[f as EntryStampField]).toEqual(old)
    }
    // e2 完全未变全部沿用
    expect(doc.stamps.entries['e2']!.present).toEqual(old)
    expect(doc.stamps.entries['e2']!.fields.label).toEqual(old)
    expect(doc.stamps.entries['e2']!.fields.updatedAt).toEqual(old)
    // e3 新增：present 与全部存在字段（含 createdAt/updatedAt/order）为提交戳
    expect(doc.stamps.entries['e3']!.present).toEqual(commit)
    for (const f of presentFieldNames(e3) as EntryStampField[]) {
      expect(doc.stamps.entries['e3']!.fields[f]).toEqual(commit)
    }
    expect(Object.keys(doc.stamps.entries['e3']!.fields).sort()).toEqual(presentFieldNames(e3))
    // tags
    expect(doc.stamps.tags['t1']).toEqual({ present: old, name: commit })
    expect(doc.stamps.tags['t2']).toEqual({ present: old, name: old })
    expect(doc.stamps.tags['t3']).toEqual({ present: commit, name: commit })
    // conflicts 保留 workingMeta 的变化并按 id 排序
    expect(doc.conflicts.map((c) => c.id)).toEqual(['c-new', 'c-old'])
    expect(doc.conflicts.find((c) => c.id === 'c-old')!.resolved).toBe(true)
    expect(doc.conflicts.find((c) => c.id === 'c-old')!.resolvedStamp).toEqual(st(1, 'dev-a'))
    // 输入冻结且未被修改
    expect(frozenWorking.entries[0]!.note).toBe('new')
  })

  it('可选字段被移除时字段戳更新为提交戳且输出不带该字段', () => {
    const head = seedHead()
    const working = clone(head.vault)
    delete (working.entries[0] as unknown as Record<string, unknown>).note
    const doc = buildLocalDoc({
      id: 'r2',
      createdAt: 0,
      deviceId: 'dev-a',
      headDoc: head,
      workingMeta: docMeta(head),
      vault: working,
    })
    expect('note' in doc.vault.entries[0]!).toBe(false)
    expect(doc.stamps.entries['e1']!.fields.note).toEqual(st(2, 'dev-a'))
    expect(doc.stamps.entries['e1']!.fields.label).toEqual(st(1, 'dev-a'))
  })

  it('消失的条目/标签新增提交戳墓碑，并保留 workingMeta 既有墓碑', () => {
    const head: RevisionDoc = {
      ...seedHead(),
      tombstones: [{ kind: 'tag', id: 'head-old-tag', stamp: st(1, 'dev-a') }],
    }
    const working = vault(
      [clone(baseEntries[0]!)],
      [clone(baseTags[0]!)],
      3000,
    )
    const oldTomb: Tombstone = { kind: 'entry', id: 'working-old', stamp: st(5, 'dev-z') }
    const workingMeta: SyncMetaState = {
      ...docMeta(head),
      tombstones: [
        oldTomb,
        { kind: 'entry', id: 'e2', stamp: st(1, 'dev-a') },
        { kind: 'entry', id: 'e2', stamp: st(1, 'dev-b') },
        { kind: 'tag', id: 't2', stamp: st(1, 'dev-a') },
      ],
    }
    const doc = buildLocalDoc({
      id: 'r2',
      createdAt: 0,
      deviceId: 'dev-a',
      headDoc: head,
      workingMeta,
      vault: working,
    })
    const commit = st(2, 'dev-a')
    expect(doc.tombstones).toEqual([
      { kind: 'entry', id: 'e2', stamp: commit },
      { kind: 'entry', id: 'working-old', stamp: st(5, 'dev-z') },
      { kind: 'tag', id: 'head-old-tag', stamp: st(1, 'dev-a') },
      { kind: 'tag', id: 't2', stamp: commit },
    ])
    expect(doc.vault.entries.map((e) => e.uuid)).toEqual(['e1'])
    expect(doc.vault.tags.map((t) => t.id)).toEqual(['t1'])
    // 继承 head 的旧 stamp 记录（含已删条目）
    expect(doc.stamps.entries['e2']).toBeDefined()
    expect(doc.stamps.entries['e2']!.present).toEqual(st(1, 'dev-a'))
  })

  it('删除后再重建同 id 条目/标签（B-06）：移除墓碑并全字段重盖新内容', () => {
    const head1 = rootDoc({
      vault: vault(
        [entry({ uuid: 'x', label: 'old-x', note: 'old-note' })],
        [tag('t1', 'OldTag')],
        100,
      ),
      id: 'r1',
      createdAt: 1,
      deviceId: 'dev-a',
    })
    const deletion = buildLocalDoc({
      id: 'r2',
      createdAt: 2,
      deviceId: 'dev-a',
      headDoc: head1,
      workingMeta: docMeta(head1),
      vault: vault([], [], 200),
    })
    expect(deletion.tombstones).toEqual([
      { kind: 'entry', id: 'x', stamp: st(2, 'dev-a') },
      { kind: 'tag', id: 't1', stamp: st(2, 'dev-a') },
    ])

    const recreatedEntry = entry({
      uuid: 'x',
      label: 'new-x',
      issuer: 'GitLab',
      note: 'new-note',
      order: 5,
      createdAt: 300,
      updatedAt: 400,
    })
    const recreation = buildLocalDoc({
      id: 'r3',
      createdAt: 3,
      deviceId: 'dev-b',
      headDoc: deletion,
      workingMeta: docMeta(deletion),
      vault: vault([recreatedEntry], [tag('t1', 'NewTag')], 500),
    })
    const commit = st(3, 'dev-b')
    expect(recreation.parents).toEqual(['r2'])
    expect(recreation.generation).toBe(3)
    expect(recreation.logicalTime).toBe(3)
    expect(recreation.tombstones).toEqual([])
    expect(recreation.vault.entries).toEqual([recreatedEntry])
    expect(recreation.vault.tags).toEqual([tag('t1', 'NewTag')])
    expect(recreation.stamps.entries['x']!.present).toEqual(commit)
    expect(Object.keys(recreation.stamps.entries['x']!.fields).sort()).toEqual(
      presentFieldNames(recreatedEntry),
    )
    for (const f of presentFieldNames(recreatedEntry) as EntryStampField[]) {
      expect(recreation.stamps.entries['x']!.fields[f]).toEqual(commit)
    }
    expect(recreation.stamps.tags['t1']).toEqual({ present: commit, name: commit })
  })

  it('workingMeta 中已存在墓碑的实体重新出现在 vault 时移除墓碑并全字段重盖', () => {
    const head = seedHead()
    const working = clone(head.vault)
    const workingMeta: SyncMetaState = {
      ...docMeta(head),
      tombstones: [
        { kind: 'entry', id: 'e1', stamp: st(3, 'old') },
        { kind: 'tag', id: 't1', stamp: st(3, 'old') },
      ],
    }
    const doc = buildLocalDoc({
      id: 'r2',
      createdAt: 0,
      deviceId: 'dev-a',
      headDoc: head,
      workingMeta,
      vault: working,
    })
    const commit = st(2, 'dev-a')
    expect(doc.tombstones).toEqual([])
    expect(doc.stamps.entries['e1']!.present).toEqual(commit)
    expect(doc.stamps.entries['e1']!.fields.label).toEqual(commit)
    expect(doc.stamps.tags['t1']).toEqual({ present: commit, name: commit })
    // 未受影响的 e2/t2 仍沿用父戳
    expect(doc.stamps.entries['e2']!.present).toEqual(st(1, 'dev-a'))
    expect(doc.stamps.tags['t2']).toEqual({ present: st(1, 'dev-a'), name: st(1, 'dev-a') })
  })

  it('父文档 stamp 缺失时以父文档戳补齐；继承父孤儿 stamp 与冲突记录', () => {
    const e1 = entry({ uuid: 'e1', note: 'a' })
    const head: RevisionDoc = deepFreeze({
      format: 1,
      id: 'head-sparse',
      parents: [],
      deviceId: 'head-dev',
      generation: 4,
      logicalTime: 5,
      createdAt: 1,
      vault: vault([e1], [tag('t1', 'T')], 10),
      tombstones: [{ kind: 'entry', id: 'orphan-tomb', stamp: st(1, 'x') }],
      conflicts: [conflict({ id: 'head-conflict' })],
      stamps: {
        entries: { orphan: { present: st(2, 'orphan-dev'), fields: { note: st(2, 'orphan-dev') } } },
        tags: {},
      } as unknown as SyncMetaState['stamps'],
    })
    const working = clone(head.vault)
    working.entries[0]!.note = 'b'
    const workingMeta: SyncMetaState = {
      tombstones: [],
      conflicts: [conflict({ id: 'working-conflict' })],
      stamps: { entries: {}, tags: {} },
    }
    const doc = buildLocalDoc({
      id: 'next',
      createdAt: 2,
      deviceId: 'dev-a',
      headDoc: head,
      workingMeta,
      vault: working,
    })
    const headStamp = st(5, 'head-dev')
    const commit = st(6, 'dev-a')
    expect(doc.generation).toBe(5)
    expect(doc.logicalTime).toBe(6)
    expect(doc.stamps.entries['orphan']).toEqual({
      present: st(2, 'orphan-dev'),
      fields: { note: st(2, 'orphan-dev') },
    })
    expect(doc.stamps.entries['e1']!.present).toEqual(headStamp)
    expect(doc.stamps.entries['e1']!.fields.note).toEqual(commit)
    expect(doc.stamps.entries['e1']!.fields.label).toEqual(headStamp)
    expect(doc.stamps.tags['t1']).toEqual({ present: headStamp, name: headStamp })
    // 继承父冲突与 workingMeta 新冲突并排序
    expect(doc.conflicts.map((c) => c.id)).toEqual(['head-conflict', 'working-conflict'])
    // 继承父墓碑
    expect(doc.tombstones).toEqual([{ kind: 'entry', id: 'orphan-tomb', stamp: st(1, 'x') }])
  })

  it('输出确定排序且不共享输入引用（含无冲突/空 stamps 场景的克隆独立性）', () => {
    const head = seedHead()
    const working = clone(head.vault)
    // 打乱输入顺序，输出应仍按 order+uuid / tag id 排序
    working.entries.reverse()
    working.tags.reverse()
    const workingMeta: SyncMetaState = {
      ...docMeta(head),
      conflicts: [
        conflict({ id: 'c-b', base: { x: [1, 2] } }),
        conflict({ id: 'c-a', base: { y: { z: 3 } } }),
      ],
    }
    const frozen = deepFreeze(clone({ head, working, workingMeta }))
    const doc1 = buildLocalDoc({
      id: 'r2',
      createdAt: 0,
      deviceId: 'dev-a',
      headDoc: frozen.head,
      workingMeta: frozen.workingMeta,
      vault: frozen.working,
    })
    const doc2 = buildLocalDoc({
      id: 'r2',
      createdAt: 0,
      deviceId: 'dev-a',
      headDoc: frozen.head,
      workingMeta: frozen.workingMeta,
      vault: frozen.working,
    })
    expect(doc1.vault.entries.map((e) => e.uuid)).toEqual(['e1', 'e2'])
    expect(doc1.vault.tags.map((t) => t.id)).toEqual(['t1', 't2'])
    expect(doc1.conflicts.map((c) => c.id)).toEqual(['c-a', 'c-b'])
    expect(Object.keys(doc1.stamps.entries)).toEqual(['e1', 'e2'])
    expect(Object.keys(doc1.stamps.tags)).toEqual(['t1', 't2'])
    expect(Object.keys(doc1.stamps.entries['e1']!.fields)).toEqual(
      ENTRY_STAMP_FIELDS.filter((f) => (working.entries.find((e) => e.uuid === 'e1') as unknown as Record<string, unknown>)[f] !== undefined).sort(),
    )
    expect(canonicalJson(doc1)).toBe(canonicalJson(doc2))
    expect(doc1.conflicts[0]).not.toBe(frozen.workingMeta.conflicts[1])
    expect(doc1.conflicts[0]!.base).not.toBe(frozen.workingMeta.conflicts[1]!.base)
    expect(doc1.stamps.entries['e1']).not.toBe(frozen.head.stamps.entries['e1'])
    expect(doc1.stamps.entries['e1']!.fields).not.toBe(frozen.head.stamps.entries['e1']!.fields)
  })

  it('workingMeta 条目 stamp 记录缺 fields 字段时安全跳过（不抛错，沿用父戳）', () => {
    const headBase = seedHead()
    const head = headBase
    const working = clone(head.vault)
    working.entries.find((e) => e.uuid === 'e1')!.note = 'changed-without-fields'
    const workingMeta: SyncMetaState = {
      ...docMeta(head),
      stamps: {
        entries: {
          ...docMeta(head).stamps.entries,
          // 运行时稀疏/旧形态：条目 stamp 记录只有 present，缺 fields（旧代码此处会抛 TypeError）
          e1: { present: st(1, 'dev-a') } as unknown as SyncMetaState['stamps']['entries'][string],
        },
        tags: docMeta(head).stamps.tags,
      },
    }
    const doc = buildLocalDoc({
      id: 'r2',
      createdAt: 2,
      deviceId: 'dev-a',
      headDoc: head,
      workingMeta,
      vault: working,
    })
    const commit = st(2, 'dev-a')
    expect(doc.stamps.entries['e1']!.fields.note).toEqual(commit)
    expect(doc.stamps.entries['e1']!.fields.label).toEqual(st(1, 'dev-a'))
    expect(doc.stamps.entries['e1']!.present).toEqual(st(1, 'dev-a'))
  })

  it('稀疏运行时 headDoc/workingMeta 缺省字段按默认空值处理', () => {
    const sparseHead = {
      format: 1,
      id: 'sparse-head',
      parents: [],
      deviceId: 'head-dev',
      generation: 1,
      logicalTime: 1,
      createdAt: 1,
      vault: vault([entry({ uuid: 'e1', note: 'a' })], [tag('t1', 'T')], 10),
    } as unknown as RevisionDoc
    const sparseMeta = {} as unknown as SyncMetaState
    const working = vault([entry({ uuid: 'e1', note: 'b' })], [tag('t1', 'T')], 20)
    const doc = buildLocalDoc({
      id: 'r2',
      createdAt: 2,
      deviceId: 'dev-a',
      headDoc: sparseHead,
      workingMeta: sparseMeta,
      vault: working,
    })
    const headStamp = st(1, 'head-dev')
    expect(doc.tombstones).toEqual([])
    expect(doc.conflicts).toEqual([])
    expect(doc.stamps.entries['e1']!.present).toEqual(headStamp)
    expect(doc.stamps.entries['e1']!.fields.note).toEqual(st(2, 'dev-a'))
    expect(doc.stamps.entries['e1']!.fields.label).toEqual(headStamp)
    expect(doc.stamps.tags['t1']).toEqual({ present: headStamp, name: headStamp })

    const root = buildLocalDoc({
      id: 'r-root',
      createdAt: 0,
      deviceId: 'dev-a',
      headDoc: null,
      workingMeta: sparseMeta,
      vault: working,
    })
    expect(root.tombstones).toEqual([])
    expect(root.conflicts).toEqual([])
    expect(root.stamps.entries['e1']!.present).toEqual(st(1, 'dev-a'))
    expect(root.stamps.tags['t1']).toEqual({ present: st(1, 'dev-a'), name: st(1, 'dev-a') })
  })

  it('排序 tie-break：同 order 按 uuid、非法 order 视为 0；同 id 冲突按 canonicalJson 排序', () => {
    const entries = [
      entry({ uuid: 'z', order: 1 }),
      entry({ uuid: 'a', order: 1 }),
      entry({ uuid: 'nan', order: Number.NaN }),
      entry({ uuid: 'undef', order: undefined as unknown as number }),
    ]
    const c1 = conflict({
      id: 'dup',
      field: 'note',
      base: null,
      sides: [
        { value: null, stamp: st(1, 'a') },
        { value: ['x'], stamp: st(2, 'b') },
      ],
    })
    const c2 = conflict({
      id: 'dup',
      field: 'label',
      base: { k: 1 },
      sides: [
        { value: { o: 1 }, stamp: st(1, 'a') },
        { value: 'y', stamp: st(2, 'b') },
      ],
    })
    const doc = buildLocalDoc({
      id: 'r',
      createdAt: 0,
      deviceId: 'dev-a',
      headDoc: null,
      workingMeta: { tombstones: [], conflicts: [c1, c2], stamps: { entries: {}, tags: {} } },
      vault: vault(entries, [], 10),
    })
    expect(doc.vault.entries.map((e) => e.uuid)).toEqual(['nan', 'undef', 'a', 'z'])
    expect(doc.conflicts.map((c) => c.field)).toEqual(['note', 'label'])
  })

  it('headDoc 存在时合入 workingMeta 较新的字段/present/name 戳，但变化字段仍用提交戳', () => {
    const head = seedHead()
    const working = clone(head.vault)
    working.entries[0]!.note = 'changed'
    const newer = st(8, 'newer-dev')
    const older = st(0, 'older-dev')
    const headMeta = docMeta(head)
    const workingMeta: SyncMetaState = {
      ...headMeta,
      stamps: {
        entries: {
          ...clone(headMeta.stamps.entries),
          e1: {
            present: newer,
            fields: {
              ...clone(headMeta.stamps.entries['e1']!.fields),
              label: newer,
              note: st(9, 'stale-newer'),
              issuer: older,
            },
          },
        },
        tags: {
          ...clone(headMeta.stamps.tags),
          t1: { present: newer, name: newer },
        },
      },
    }
    const doc = buildLocalDoc({
      id: 'r2',
      createdAt: 0,
      deviceId: 'dev-a',
      headDoc: head,
      workingMeta,
      vault: working,
    })
    const commit = st(2, 'dev-a')
    expect(doc.stamps.entries['e1']!.fields.note).toEqual(commit)
    expect(doc.stamps.entries['e1']!.fields.label).toEqual(newer)
    expect(doc.stamps.entries['e1']!.fields.issuer).toEqual(st(1, 'dev-a'))
    expect(doc.stamps.entries['e1']!.present).toEqual(newer)
    expect(doc.stamps.entries['e2']!.fields.label).toEqual(st(1, 'dev-a'))
    expect(doc.stamps.tags['t1']).toEqual({ present: newer, name: newer })
    expect(doc.stamps.tags['t2']).toEqual({ present: st(1, 'dev-a'), name: st(1, 'dev-a') })
  })

  it('workingMeta 中已解决冲突但字段值未变时提交仍包含更新后的冲突记录（B-04 / I-03）', () => {
    const headBase = seedHead()
    const c = conflict({ id: 'c1', targetId: 'e1', field: 'note', winner: 1 })
    const head: RevisionDoc = { ...headBase, conflicts: [c] }
    const resolved: ConflictRecord = { ...clone(c), resolved: true, resolvedStamp: st(2, 'dev-a') }
    const workingMeta: SyncMetaState = { ...docMeta(head), conflicts: [resolved] }
    const working = clone(head.vault)
    expect(canonicalJson(stripVaultRev(working))).toBe(canonicalJson(stripVaultRev(head.vault)))
    expect(isDirty(head, workingMeta, working)).toBe(true)
    const doc = buildLocalDoc({
      id: 'r2',
      createdAt: 0,
      deviceId: 'dev-a',
      headDoc: head,
      workingMeta,
      vault: working,
    })
    expect(doc.conflicts).toHaveLength(1)
    expect(doc.conflicts[0]!.resolved).toBe(true)
    expect(doc.conflicts[0]!.resolvedStamp).toEqual(st(2, 'dev-a'))
    expect(canonicalJson(doc.vault)).toBe(canonicalJson(head.vault))
    expect(doc.parents).toEqual([head.id])
    // 字段值未变，字段戳沿用父戳（仅元数据变更被提交）
    expect(doc.stamps.entries['e1']!.fields.note).toEqual(st(1, 'dev-a'))
  })
})

describe('collectConflicts 已解决冲突 100 条裁剪（与 mergeState 同口径）', () => {
  it('workingMeta 与 headDoc 继承冲突合并：未解决全保留，已解决按 (resolvedStamp,id) 保留最新 100 且与 mergeState 一致', () => {
    const resolvedWorking = Array.from({ length: 70 }, (_, i) => conflict({
      id: `r${String(i + 1).padStart(3, '0')}`,
      resolved: true,
      resolvedStamp: st(i + 1, 'dev-a'),
    }))
    const resolvedHead = Array.from({ length: 60 }, (_, i) => conflict({
      id: `h${String(i + 1).padStart(3, '0')}`,
      resolved: true,
      resolvedStamp: st(i + 1, 'dev-b'),
    }))
    const openWorking = conflict({ id: 'open-w' })
    const openHead = conflict({ id: 'open-h' })
    const headDoc: RevisionDoc = {
      format: 1,
      id: 'head',
      parents: [],
      deviceId: 'dev-a',
      generation: 1,
      logicalTime: 200,
      createdAt: 1,
      vault: vault([], []),
      tombstones: [],
      conflicts: [...resolvedHead, openHead],
      stamps: { entries: {}, tags: {} },
    }
    const workingMeta: SyncMetaState = {
      tombstones: [],
      conflicts: [...resolvedWorking, openWorking],
      stamps: { entries: {}, tags: {} },
    }
    const doc = buildLocalDoc({
      id: 'next',
      createdAt: 2,
      deviceId: 'dev-a',
      headDoc,
      workingMeta,
      vault: vault([], []),
    })
    expect(doc.conflicts.filter((c) => !c.resolved).map((c) => c.id).sort()).toEqual(['open-h', 'open-w'])
    const keptResolved = doc.conflicts.filter((c) => c.resolved)
    expect(keptResolved).toHaveLength(100)
    const keptIds = new Set(keptResolved.map((c) => c.id))
    // 全序 (logicalTime, deviceId)：lt1..lt15 各有 dev-a(r) 与 dev-b(h) 共 30 条最旧被裁
    for (const dropped of ['r001', 'h001', 'r015', 'h015']) expect(keptIds.has(dropped)).toBe(false)
    for (const kept of ['r016', 'h016', 'r070', 'h060']) expect(keptIds.has(kept)).toBe(true)
    // 与 mergeState 的裁剪集合完全一致
    const snapB = {
      vault: vault([], []),
      tombstones: [],
      conflicts: [...resolvedWorking, openWorking],
      stamps: { entries: {}, tags: {} },
    }
    const merged = mergeState(null, docToSnapshot(headDoc), snapB).snapshot
    const mergedResolvedIds = new Set(merged.conflicts.filter((c) => c.resolved).map((c) => c.id))
    expect(mergedResolvedIds).toEqual(new Set([...keptIds]))
  })
})
