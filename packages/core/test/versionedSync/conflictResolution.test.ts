// packages/core/test/versionedSync/conflictResolution.test.ts
// Task 3：resolveConflict 纯函数（I-01..I-08 相关纯函数行为）
import { describe, expect, it } from 'vitest'
import { clone, conflict, deepFreeze, entry, st, tag, vault } from './helpers/task3Fixtures'
import type { OtpEntry } from '../../src/model'
import { type ConflictRecord, type SyncMetaState } from '../../src/sync/versioned/types'
import { emptyMeta } from '../../src/sync/versioned/stamps'
import { buildLocalDoc, docMeta, isDirty } from '../../src/sync/versioned/localCommit'
import { resolveConflict } from '../../src/sync/versioned/conflictResolution'

function metaWith(conflictRecord: ConflictRecord, overrides: Partial<SyncMetaState> = {}): SyncMetaState {
  return {
    tombstones: [{ kind: 'entry', id: 'gone', stamp: st(1, 'old') }],
    conflicts: [conflictRecord],
    stamps: {
      entries: {
        e1: {
          present: st(1, 'dev-a'),
          fields: {
            type: st(1, 'dev-a'),
            issuer: st(1, 'dev-a'),
            label: st(1, 'dev-a'),
            secret: st(1, 'dev-a'),
            algorithm: st(1, 'dev-a'),
            digits: st(1, 'dev-a'),
            period: st(1, 'dev-a'),
            tagIds: st(1, 'dev-a'),
            order: st(1, 'dev-a'),
            createdAt: st(1, 'dev-a'),
            updatedAt: st(1, 'dev-a'),
            note: st(1, 'dev-a'),
          },
        },
      },
      tags: {
        t1: { present: st(1, 'dev-a'), name: st(1, 'dev-a') },
      },
    },
    ...overrides,
  }
}

describe('resolveConflict：校验与不可变性', () => {
  it('冲突 id 不存在时抛出 合并冲突记录不存在', () => {
    const v = deepFreeze(vault([entry()], [tag('t1', 'Work')]))
    const meta = deepFreeze(metaWith(conflict({ id: 'c1' })))
    expect(() => resolveConflict(v, meta, 'missing', 0, st(5), 5000)).toThrow(
      new Error('合并冲突记录不存在'),
    )
    expect(meta.conflicts[0]!.resolved).toBe(false)
  })

  it('pick 非 0/1 时抛错且不修改输入', () => {
    const v = deepFreeze(vault([entry()], [tag('t1', 'Work')]))
    const meta = deepFreeze(metaWith(conflict({ id: 'c1' })))
    for (const bad of [2, -1, 0.5, '0' as unknown as 0, null as unknown as 0]) {
      expect(() => resolveConflict(v, meta, 'c1', bad as 0 | 1, st(5), 5000)).toThrow(Error)
    }
    expect(meta.conflicts[0]!.resolved).toBe(false)
  })

  it('返回全新对象，不修改冻结入参且不共享嵌套引用', () => {
    const v = deepFreeze(vault([entry({ note: 'current' })], [tag('t1', 'Work')], 1000, 7))
    const c = conflict({ id: 'c1' })
    const meta = deepFreeze(metaWith(c))
    const stamp = st(5, 'dev-r')
    const result = resolveConflict(v, meta, 'c1', 0, stamp, 5000)
    expect(meta.conflicts[0]!.resolved).toBe(false)
    expect(meta.conflicts[0]!.resolvedStamp).toBeNull()
    expect(v.entries[0]!.note).toBe('current')
    expect(v.updatedAt).toBe(1000)
    expect(v.rev).toBe(7)

    expect(result.vault).not.toBe(v)
    expect(result.vault.entries).not.toBe(v.entries)
    expect(result.vault.entries[0]).not.toBe(v.entries[0])
    expect(result.vault.tags).not.toBe(v.tags)
    expect(result.vault.tags[0]).not.toBe(v.tags[0])
    // 非目标字段/条目克隆独立
    expect(result.meta).not.toBe(meta)
    expect(result.meta.tombstones).not.toBe(meta.tombstones)
    expect(result.meta.tombstones[0]).not.toBe(meta.tombstones[0])
    expect(result.meta.conflicts).not.toBe(meta.conflicts)
    expect(result.meta.conflicts[0]).not.toBe(meta.conflicts[0])
    expect(result.meta.conflicts[0]!.sides).not.toBe(meta.conflicts[0]!.sides)
    expect(result.meta.conflicts[0]!.sides[0]).not.toBe(meta.conflicts[0]!.sides[0])
    expect(result.meta.conflicts[0]!.resolvedStamp).not.toBe(stamp)
    expect(result.meta.stamps).not.toBe(meta.stamps)
    expect(result.meta.stamps.entries).not.toBe(meta.stamps.entries)
    expect(result.meta.stamps.entries['e1']).not.toBe(meta.stamps.entries['e1'])
    expect(result.meta.stamps.entries['e1']!.fields).not.toBe(meta.stamps.entries['e1']!.fields)
    expect(result.meta.stamps.entries['e1']!.present).not.toBe(meta.stamps.entries['e1']!.present)
    expect(result.meta.stamps.tags['t1']).not.toBe(meta.stamps.tags['t1'])
    // rev 等其余 vault 字段保留（本函数不负责剥 rev）
    expect(result.vault.rev).toBe(7)
  })
})

describe('resolveConflict：字段冲突取边', () => {
  it('条目字段冲突 pick 0/1 分别写入对应侧值、字段戳、updatedAt 与 resolvedStamp', () => {
    const original = entry({ note: 'current' })
    for (const pick of [0, 1] as const) {
      const v = deepFreeze(vault([original, entry({ uuid: 'e2', order: 2 })], [tag('t1', 'Work')]))
      const metaObj = metaWith(conflict({ id: 'c1', field: 'note' }))
      metaObj.stamps.entries['e2'] = { present: st(3, 'x'), fields: { label: st(3, 'x') } }
      const meta = deepFreeze(clone(metaObj))
      const stamp = st(5, 'dev-r')
      const { vault: outVault, meta: outMeta } = resolveConflict(v, meta, 'c1', pick, stamp, 5000)
      const chosen = pick === 0 ? 'left' : 'right'

      expect(outVault.entries[0]!.note).toBe(chosen)
      expect(outVault.entries[0]!.updatedAt).toBe(5000)
      expect(outVault.entries[0]!.label).toBe(original.label)
      expect(outVault.entries[1]).toEqual(v.entries[1])
      expect(outVault.updatedAt).toBe(5000)
      expect(outVault.rev).toBeUndefined()

      const rec = outMeta.stamps.entries['e1']!
      expect(rec.present).toEqual(st(1, 'dev-a'))
      expect(rec.fields.note).toEqual(stamp)
      expect(rec.fields.label).toEqual(st(1, 'dev-a'))
      expect(rec.fields.updatedAt).toEqual(st(1, 'dev-a'))
      expect(outMeta.stamps.entries['e2']).toEqual(meta.stamps.entries['e2'])
      expect(outMeta.stamps.tags['t1']).toEqual({ present: st(1, 'dev-a'), name: st(1, 'dev-a') })

      const resolved = outMeta.conflicts[0]!
      expect(resolved.id).toBe('c1')
      expect(resolved.resolved).toBe(true)
      expect(resolved.resolvedStamp).toEqual(stamp)
      // 其余冲突字段不变
      expect(resolved.base).toBe('base')
      expect(resolved.winner).toBe(1)
      expect(resolved.sides).toEqual(meta.conflicts[0]!.sides)
      // tombstones 与其它元数据保留
      expect(outMeta.tombstones).toEqual(meta.tombstones)
      expect(outMeta.tombstones).not.toBe(meta.tombstones)
      // 输入未被修改
      expect(v.entries[0]!.note).toBe('current')
      expect(meta.conflicts[0]!.resolved).toBe(false)
      // 只更新目标冲突，其余冲突克隆保留
      expect(outMeta.conflicts[0]).not.toBe(meta.conflicts[0])
    }
  })

  it('无值变化时仅确认解决：字段戳仍更新、vault.updatedAt 更新，且相对 head 仍为脏', () => {
    const v = vault([entry({ note: 'right' })], [tag('t1', 'Work')], 1000)
    const head = buildLocalDoc({
      id: 'r1',
      createdAt: 1,
      deviceId: 'dev-a',
      headDoc: null,
      workingMeta: emptyMeta(),
      vault: v,
    })
    const c = conflict({
      id: 'c1',
      field: 'note',
      sides: [
        { value: 'right', stamp: st(1, 'dev-a') },
        { value: 'left', stamp: st(1, 'dev-b') },
      ],
      winner: 0,
    })
    const headWithConflict = { ...head, conflicts: [c] }
    const workingMeta = { ...docMeta(headWithConflict), conflicts: [c] }
    expect(isDirty(headWithConflict, workingMeta, headWithConflict.vault)).toBe(false)

    const stamp = st(2, 'dev-a')
    const resolved = resolveConflict(
      headWithConflict.vault,
      workingMeta,
      'c1',
      0,
      stamp,
      5000,
    )
    expect(resolved.vault.entries[0]!.note).toBe('right')
    expect(resolved.meta.stamps.entries['e1']!.fields.note).toEqual(stamp)
    expect(resolved.meta.conflicts[0]!.resolved).toBe(true)
    expect(resolved.meta.conflicts[0]!.resolvedStamp).toEqual(stamp)
    expect(isDirty(headWithConflict, resolved.meta, resolved.vault)).toBe(true)
  })

  it('标签 name 冲突更新 name 与 name 戳，保留 present，标签无时间戳字段', () => {
    const v = deepFreeze(vault([entry()], [tag('t1', 'Old')]))
    const meta = deepFreeze(
      metaWith(
        conflict({
          id: 'tag-c1',
          kind: 'tag',
          targetId: 't1',
          field: 'name',
          base: 'Old',
          sides: [
            { value: 'LeftName', stamp: st(1, 'dev-a') },
            { value: 'RightName', stamp: st(2, 'dev-b') },
          ],
        }),
      ),
    )
    const stamp = st(9, 'resolver')
    const { vault: outVault, meta: outMeta } = resolveConflict(v, meta, 'tag-c1', 1, stamp, 6000)
    expect(outVault.tags).toEqual([{ id: 't1', name: 'RightName' }])
    expect('updatedAt' in outVault.tags[0]!).toBe(false)
    expect(outVault.entries).toEqual(v.entries)
    expect(outVault.updatedAt).toBe(6000)
    expect(outMeta.stamps.tags['t1']).toEqual({ present: st(1, 'dev-a'), name: stamp })
    expect(outMeta.conflicts[0]!.resolved).toBe(true)
    expect(outMeta.conflicts[0]!.resolvedStamp).toEqual(stamp)
  })

  it('目标实体的 stamp 记录缺失时补齐（条目 present=stamp，标签 present/name=stamp）', () => {
    const v = vault([entry()], [tag('t1', 'Old')])
    const metaEntryMissing: SyncMetaState = {
      tombstones: [],
      conflicts: [conflict({ id: 'c-entry', field: 'note' })],
      stamps: { entries: {}, tags: {} },
    }
    const stamp = st(4, 'dev-r')
    const entryRes = resolveConflict(v, metaEntryMissing, 'c-entry', 0, stamp, 7000)
    expect(entryRes.meta.stamps.entries['e1']).toEqual({
      present: stamp,
      fields: { note: stamp },
    })
    expect(entryRes.meta.stamps.entries['e1']!.present).not.toBe(stamp)

    const metaTagMissing: SyncMetaState = {
      tombstones: [],
      conflicts: [
        conflict({
          id: 'c-tag',
          kind: 'tag',
          targetId: 't1',
          field: 'name',
          sides: [
            { value: 'A', stamp: stamp },
            { value: 'B', stamp: stamp },
          ],
        }),
      ],
      stamps: { entries: {}, tags: {} },
    }
    const tagRes = resolveConflict(v, metaTagMissing, 'c-tag', 1, stamp, 7100)
    expect(tagRes.meta.stamps.tags['t1']).toEqual({ present: stamp, name: stamp })
    expect(tagRes.vault.tags[0]!.name).toBe('B')
  })

  it('目标条目/标签不存在且 stamp 表也无记录时优雅返回（仍标记已解决与刷新 vault.updatedAt）', () => {
    const v = vault([], [], 10)
    const meta: SyncMetaState = {
      tombstones: [],
      conflicts: [
        conflict({ id: 'c-ghost', targetId: 'ghost', field: 'note' }),
        conflict({
          id: 'c-ghost-tag',
          kind: 'tag',
          targetId: 'gt',
          field: 'name',
          sides: [
            { value: 'A', stamp: st(1, 'a') },
            { value: 'B', stamp: st(2, 'b') },
          ],
        }),
      ],
      stamps: { entries: {}, tags: {} },
    }
    const stamp = st(5, 'dev-r')
    const eRes = resolveConflict(v, meta, 'c-ghost', 0, stamp, 8000)
    expect(eRes.vault.updatedAt).toBe(8000)
    expect(eRes.meta.conflicts[0]!.resolved).toBe(true)
    expect(eRes.meta.stamps.entries).toEqual({})
    const tRes = resolveConflict(v, meta, 'c-ghost-tag', 0, stamp, 8100)
    expect(tRes.vault.updatedAt).toBe(8100)
    expect(tRes.meta.conflicts[1]!.resolved).toBe(true)
    expect(tRes.meta.stamps.tags).toEqual({})
  })
})

describe('resolveConflict：额外边界', () => {
  it('重复解决已解决冲突覆盖 resolvedStamp，并克隆其它已解决冲突', () => {
    const v = vault([entry()], [tag('t1', 'Work')])
    const already = conflict({
      id: 'c-done',
      resolved: true,
      resolvedStamp: st(7, 'old-resolver'),
    })
    const target = conflict({ id: 'c-open', field: 'note' })
    const meta = metaWith(target, { conflicts: [already, target] })
    const stamp = st(9, 'new-resolver')
    const res = resolveConflict(v, meta, 'c-open', 0, stamp, 9500)
    expect(res.meta.conflicts[0]).toEqual(already)
    expect(res.meta.conflicts[0]).not.toBe(already)
    expect(res.meta.conflicts[0]!.resolvedStamp).not.toBe(already.resolvedStamp)
    expect(res.meta.conflicts[1]!.resolved).toBe(true)
    expect(res.meta.conflicts[1]!.resolvedStamp).toEqual(stamp)

    const again = resolveConflict(res.vault, res.meta, 'c-open', 1, st(10, 'later'), 9600)
    expect(again.meta.conflicts[1]!.resolvedStamp).toEqual(st(10, 'later'))
    expect(again.meta.conflicts[1]!.resolved).toBe(true)
  })

  it('目标 stamp 记录缺失 fields 或含 undefined 字段值时仍可安全补齐/跳过', () => {
    const v = vault([entry()], [tag('t1', 'Work')])
    const meta: SyncMetaState = {
      tombstones: [],
      conflicts: [conflict({ id: 'c-sparse', field: 'note' })],
      stamps: {
        entries: {
          e1: {
            present: st(1, 'dev-a'),
            fields: { label: st(1, 'dev-a'), note: undefined, issuer: undefined },
          },
        },
        tags: {},
      },
    }
    const stamp = st(4, 'dev-r')
    const res = resolveConflict(v, meta, 'c-sparse', 0, stamp, 9700)
    expect(res.meta.stamps.entries['e1']!.present).toEqual(st(1, 'dev-a'))
    expect(res.meta.stamps.entries['e1']!.fields.label).toEqual(st(1, 'dev-a'))
    expect(res.meta.stamps.entries['e1']!.fields.note).toEqual(stamp)
    expect('issuer' in res.meta.stamps.entries['e1']!.fields).toBe(false)

    const missingFieldsMeta: SyncMetaState = {
      tombstones: [],
      conflicts: [conflict({ id: 'c-missing-fields', field: 'note' })],
      stamps: {
        entries: {
          e1: { present: st(1, 'dev-a') } as unknown as SyncMetaState['stamps']['entries'][string],
        },
        tags: {},
      },
    }
    const res2 = resolveConflict(v, missingFieldsMeta, 'c-missing-fields', 1, stamp, 9800)
    expect(res2.meta.stamps.entries['e1']).toEqual({
      present: st(1, 'dev-a'),
      fields: { note: stamp },
    })
  })

  it('cloneMeta 对稀疏条目/标签 stamp 记录兜底（缺 present/name 不抛错）', () => {
    const v = vault([entry()], [tag('t1', 'Work')])
    const stamp = st(4, 'dev-r')
    const meta: SyncMetaState = {
      tombstones: [],
      conflicts: [conflict({ id: 'c-sparse-stamps', field: 'note' })],
      stamps: {
        entries: {
          e1: { present: st(1, 'dev-a'), fields: { note: st(1, 'dev-a') } },
          eNoPresent: {
            fields: { label: st(2, 'x') },
          } as unknown as SyncMetaState['stamps']['entries'][string],
        },
        tags: {
          t1: { present: st(1, 'dev-a'), name: st(1, 'dev-a') },
          tNoName: {
            present: st(3, 'only-present'),
          } as unknown as SyncMetaState['stamps']['tags'][string],
          tNoPresent: {
            name: st(5, 'only-name'),
          } as unknown as SyncMetaState['stamps']['tags'][string],
          tEmpty: {} as unknown as SyncMetaState['stamps']['tags'][string],
        },
      },
    }
    const res = resolveConflict(v, meta, 'c-sparse-stamps', 0, stamp, 9900)
    expect(res.meta.stamps.entries['eNoPresent']).toEqual({
      present: stamp,
      fields: { label: st(2, 'x') },
    })
    expect(res.meta.stamps.tags['tNoName']).toEqual({
      present: st(3, 'only-present'),
      name: st(3, 'only-present'),
    })
    expect(res.meta.stamps.tags['tNoPresent']).toEqual({
      present: st(5, 'only-name'),
      name: st(5, 'only-name'),
    })
    expect(res.meta.stamps.tags['tEmpty']).toEqual({ present: stamp, name: stamp })
  })
})

describe('resolveConflict：present 冲突与字段删除', () => {
  it('条目普通字段冲突选到 null 侧只删除该字段并盖字段戳，不删除整个条目', () => {
    const v = deepFreeze(vault([entry({ note: 'alive' }), entry({ uuid: 'e2', order: 2 })], [tag('t1', 'T')]))
    const c = conflict({
      id: 'c-null',
      field: 'note',
      sides: [
        { value: 'kept', stamp: st(1, 'dev-a') },
        { value: null, stamp: st(2, 'dev-b') },
      ],
    })
    const meta = deepFreeze(metaWith(c))
    const stamp = st(8, 'dev-r')
    const { vault: outVault, meta: outMeta } = resolveConflict(v, meta, 'c-null', 1, stamp, 9000)
    expect(outVault.entries.map((e) => e.uuid)).toEqual(['e1', 'e2'])
    expect('note' in outVault.entries[0]!).toBe(false)
    expect(outVault.entries[0]!.updatedAt).toBe(9000)
    expect(outVault.entries[1]).toEqual(v.entries[1])
    expect(outVault.tags).toEqual(v.tags)
    expect(outVault.updatedAt).toBe(9000)
    expect(outMeta.stamps.entries['e1']!.present).toEqual(st(1, 'dev-a'))
    expect(outMeta.stamps.entries['e1']!.fields.note).toEqual(stamp)
    expect(outMeta.stamps.entries['e1']!.fields.label).toEqual(st(1, 'dev-a'))
    expect(outMeta.stamps.entries['e2']).toBeUndefined()
    expect(outMeta.stamps.tags['t1']).toEqual(meta.stamps.tags['t1'])
    expect(outMeta.conflicts[0]!.resolved).toBe(true)
    expect(outMeta.conflicts[0]!.resolvedStamp).toEqual(stamp)
    expect(outMeta.tombstones).toEqual(meta.tombstones)
  })

  it('field=present 冲突选非空侧保留/恢复实体并全字段盖戳，选 null 侧删除条目', () => {
    const alive = entry({ note: 'alive' })
    const stamp = st(8, 'dev-r')
    const makePresentConflict = (id: string, entity: OtpEntry) =>
      conflict({
        id,
        field: 'present',
        base: entity,
        sides: [
          { value: entity, stamp: st(2, 'dev-b') },
          { value: null, stamp: st(1, 'dev-a') },
        ],
      })

    // 选非空侧：目标已存在 → 保留/替换为 side.value 实体，移除目标墓碑并全字段盖戳
    const vHave = vault([alive, entry({ uuid: 'e2', order: 2 })], [tag('t1', 'T')])
    const metaHave = metaWith(makePresentConflict('c-present-keep', alive), {
      tombstones: [
        { kind: 'entry', id: 'e1', stamp: st(1, 'old') },
        { kind: 'tag', id: 'gone', stamp: st(1, 'old') },
      ],
    })
    const kept = resolveConflict(vHave, metaHave, 'c-present-keep', 0, stamp, 9100)
    expect(kept.vault.entries.map((e) => e.uuid)).toEqual(['e1', 'e2'])
    expect(kept.vault.entries[0]).toEqual({ ...alive, updatedAt: 9100 })
    expect(kept.vault.entries[0]).not.toBe(alive)
    expect(kept.vault.updatedAt).toBe(9100)
    expect(kept.meta.tombstones).toEqual([{ kind: 'tag', id: 'gone', stamp: st(1, 'old') }])
    expect(kept.meta.stamps.entries['e1']!.present).toEqual(stamp)
    for (const f of Object.keys(kept.meta.stamps.entries['e1']!.fields)) {
      expect(kept.meta.stamps.entries['e1']!.fields[f as keyof typeof kept.meta.stamps.entries['e1']['fields']]).toEqual(stamp)
    }
    expect(kept.meta.stamps.entries['e1']!.fields.note).toEqual(stamp)
    expect(kept.meta.stamps.entries['e2']).toBeUndefined()
    expect(kept.meta.stamps.tags['t1']).toEqual(metaHave.stamps.tags['t1'])
    expect(kept.meta.conflicts[0]!.resolved).toBe(true)
    expect(kept.meta.conflicts[0]!.resolvedStamp).toEqual(stamp)

    // 选非空侧：目标缺失 → 从 side.value 恢复实体（深拷贝）并全字段盖戳
    const vMissing = vault([entry({ uuid: 'e2', order: 2 })], [tag('t1', 'T')])
    const metaMissing = metaWith(makePresentConflict('c-present-restore', alive), {
      tombstones: [{ kind: 'entry', id: 'e1', stamp: st(1, 'old') }],
    })
    const restored = resolveConflict(vMissing, metaMissing, 'c-present-restore', 0, stamp, 9150)
    expect(restored.vault.entries.map((e) => e.uuid)).toEqual(['e2', 'e1'])
    expect(restored.vault.entries[1]).toEqual({ ...alive, updatedAt: 9150 })
    expect(restored.vault.entries[1]).not.toBe(alive)
    expect(restored.vault.updatedAt).toBe(9150)
    expect(restored.meta.tombstones).toEqual([])
    expect(restored.meta.stamps.entries['e1']!.present).toEqual(stamp)
    expect(restored.meta.stamps.entries['e1']!.fields.note).toEqual(stamp)
    expect(restored.meta.stamps.entries['e1']!.fields.tagIds).toEqual(stamp)
    expect(restored.meta.conflicts[0]!.resolved).toBe(true)

    // 选 null 侧：删除整个条目并移除 stamp 记录，保留其它墓碑
    const deleted = resolveConflict(vHave, metaHave, 'c-present-keep', 1, stamp, 9200)
    expect(deleted.vault.entries.map((e) => e.uuid)).toEqual(['e2'])
    expect(deleted.vault.tags).toEqual(vHave.tags)
    expect(deleted.vault.updatedAt).toBe(9200)
    expect(deleted.meta.stamps.entries['e1']).toBeUndefined()
    expect(deleted.meta.stamps.tags['t1']).toEqual(metaHave.stamps.tags['t1'])
    expect(deleted.meta.tombstones).toEqual(metaHave.tombstones)
    expect(deleted.meta.conflicts[0]!.resolved).toBe(true)
  })

  it('标签 present 冲突选非空侧保留/恢复标签并盖戳，选 null 侧删除标签', () => {
    const stamp = st(8, 'dev-r')
    const sideTag = tag('t1', 'FromSide')
    const c = conflict({
      id: 'c-tag-present',
      kind: 'tag',
      targetId: 't1',
      field: 'present',
      base: sideTag,
      sides: [
        { value: sideTag, stamp: st(2, 'dev-b') },
        { value: null, stamp: st(1, 'dev-a') },
      ],
    })
    const vExisting = vault([entry()], [tag('t1', 'Old'), tag('t2', 'Keep')])
    const metaExisting = metaWith(c, {
      tombstones: [
        { kind: 'tag', id: 't1', stamp: st(1, 'old') },
        { kind: 'entry', id: 'gone', stamp: st(1, 'old') },
      ],
    })
    const kept = resolveConflict(vExisting, metaExisting, 'c-tag-present', 0, stamp, 9400)
    expect(kept.vault.tags).toEqual([tag('t1', 'FromSide'), tag('t2', 'Keep')])
    expect('updatedAt' in kept.vault.tags[0]!).toBe(false)
    expect(kept.vault.updatedAt).toBe(9400)
    expect(kept.meta.stamps.tags['t1']).toEqual({ present: stamp, name: stamp })
    expect(kept.meta.tombstones).toEqual([{ kind: 'entry', id: 'gone', stamp: st(1, 'old') }])
    expect(kept.meta.conflicts[0]!.resolved).toBe(true)

    const vMissing = vault([entry()], [tag('t2', 'Keep')])
    const metaMissing = metaWith(c, {
      tombstones: [],
      stamps: { entries: {}, tags: {} },
    })
    const restored = resolveConflict(vMissing, metaMissing, 'c-tag-present', 0, stamp, 9500)
    expect(restored.vault.tags).toEqual([tag('t2', 'Keep'), tag('t1', 'FromSide')])
    expect(restored.vault.updatedAt).toBe(9500)
    expect(restored.meta.stamps.tags['t1']).toEqual({ present: stamp, name: stamp })
    expect(restored.meta.conflicts[0]!.resolved).toBe(true)

    const deleted = resolveConflict(vExisting, metaExisting, 'c-tag-present', 1, stamp, 9600)
    expect(deleted.vault.tags).toEqual([tag('t2', 'Keep')])
    expect(deleted.vault.entries).toEqual(vExisting.entries)
    expect(deleted.vault.updatedAt).toBe(9600)
    expect(deleted.meta.stamps.tags['t1']).toBeUndefined()
  })

  it('标签普通字段 name 冲突选 null 侧只删除 name 字段并盖 name 戳，不删除标签', () => {
    const v = vault([entry()], [tag('t1', 'Work'), tag('t2', 'Keep')])
    const c = conflict({
      id: 'c-tag-null-name',
      kind: 'tag',
      targetId: 't1',
      field: 'name',
      sides: [
        { value: 'Work', stamp: st(1, 'dev-a') },
        { value: null, stamp: st(2, 'dev-b') },
      ],
    })
    const meta = metaWith(c)
    const stamp = st(7, 'dev-r')
    const res = resolveConflict(v, meta, 'c-tag-null-name', 1, stamp, 9700)
    expect(res.vault.tags).toEqual([{ id: 't1' }, tag('t2', 'Keep')])
    expect('name' in res.vault.tags[0]!).toBe(false)
    expect('updatedAt' in res.vault.tags[0]!).toBe(false)
    expect(res.vault.entries).toEqual(v.entries)
    expect(res.vault.updatedAt).toBe(9700)
    expect(res.meta.stamps.tags['t1']).toEqual({ present: st(1, 'dev-a'), name: stamp })
    expect(res.meta.conflicts[0]!.resolved).toBe(true)
    expect(res.meta.conflicts[0]!.resolvedStamp).toEqual(stamp)
  })

  it('删除目标不存在时不抛错，仍刷新 vault.updatedAt 与冲突状态', () => {
    const v = vault([entry({ uuid: 'e2' })], [tag('t2', 'T')])
    const meta: SyncMetaState = {
      tombstones: [],
      conflicts: [
        conflict({ id: 'c-del-missing', targetId: 'missing', field: 'present', sides: [{ value: null, stamp: st(1) }, { value: { uuid: 'missing' }, stamp: st(2) }] }),
      ],
      stamps: {
        entries: {},
        tags: { t1: { present: st(1), name: st(1) } },
      },
    }
    const res = resolveConflict(v, meta, 'c-del-missing', 0, st(3, 'r'), 9800)
    expect(res.vault.entries.map((e) => e.uuid)).toEqual(['e2'])
    expect(res.vault.updatedAt).toBe(9800)
    expect(res.meta.conflicts[0]!.resolved).toBe(true)
  })
})

describe('resolveConflict 已解决冲突 100 条裁剪（与 mergeState 同口径）', () => {
  it('解决新冲突后已解决超 100：按 (resolvedStamp,id) 保留最新 100，未解决全部保留', () => {
    const resolved = Array.from({ length: 110 }, (_, i) => conflict({
      id: `r${String(i + 1).padStart(3, '0')}`,
      resolved: true,
      resolvedStamp: st(i + 1, 'dev-a'),
    }))
    const openA = conflict({ id: 'open-a', field: 'note' })
    const openB = conflict({ id: 'open-b', field: 'note' })
    const meta: SyncMetaState = {
      tombstones: [],
      conflicts: [...resolved, openA, openB],
      stamps: { entries: {}, tags: {} },
    }
    const res = resolveConflict(vault([entry()]), meta, 'open-a', 0, st(300, 'resolver'), 5000)
    expect(res.meta.conflicts.filter((c) => !c.resolved).map((c) => c.id)).toEqual(['open-b'])
    const keptResolved = res.meta.conflicts.filter((c) => c.resolved)
    expect(keptResolved).toHaveLength(100)
    const keptIds = new Set(keptResolved.map((c) => c.id))
    expect(keptIds.has('open-a')).toBe(true)
    expect(keptIds.has('r012')).toBe(true)
    expect(keptIds.has('r110')).toBe(true)
    expect(keptIds.has('r011')).toBe(false)
    // 不修改入参
    expect(meta.conflicts).toHaveLength(112)
  })
})
