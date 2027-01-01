// packages/core/src/sync/versioned/conflictResolution.ts
// Task 3：冲突解决纯函数（spec §6.2 解决动作 / §7.1）
import type { OtpEntry, Tag, Vault } from '../../model'
import { capResolvedConflicts } from './stamps'
import {
  ENTRY_SEMANTIC_FIELDS,
  type ConflictRecord,
  type EntryStampField,
  type Stamp,
  type StampTable,
  type SyncMetaState,
  type Tombstone,
} from './types'

const ENTRY_STAMP_FIELDS: readonly EntryStampField[] = [
  ...ENTRY_SEMANTIC_FIELDS,
  'order',
  'createdAt',
  'updatedAt',
]

function cloneStamp(s: Stamp): Stamp {
  return { logicalTime: s.logicalTime, deviceId: s.deviceId }
}

function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => cloneValue(v)) as unknown as T
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = cloneValue(v)
    return out as T
  }
  return value
}

function cloneTombstone(t: Tombstone): Tombstone {
  return { kind: t.kind, id: t.id, stamp: cloneStamp(t.stamp) }
}

function cloneConflict(c: ConflictRecord): ConflictRecord {
  return {
    id: c.id,
    kind: c.kind,
    targetId: c.targetId,
    field: c.field,
    base: cloneValue(c.base),
    sides: [
      { value: cloneValue(c.sides[0].value), stamp: cloneStamp(c.sides[0].stamp) },
      { value: cloneValue(c.sides[1].value), stamp: cloneStamp(c.sides[1].stamp) },
    ],
    winner: c.winner,
    resolved: c.resolved,
    resolvedStamp: c.resolvedStamp ? cloneStamp(c.resolvedStamp) : null,
  }
}

function cloneEntryStampRecord(
  rec: StampTable['entries'][string],
  fallback: Stamp,
): StampTable['entries'][string] {
  const fields: Partial<Record<EntryStampField, Stamp>> = {}
  for (const [k, v] of Object.entries(rec.fields ?? {})) {
    if (v !== undefined) fields[k as EntryStampField] = cloneStamp(v)
  }
  return { present: cloneStamp(rec.present ?? fallback), fields }
}

function cloneTagStampRecord(
  rec: StampTable['tags'][string],
  fallback: Stamp,
): StampTable['tags'][string] {
  return {
    present: cloneStamp(rec.present ?? rec.name ?? fallback),
    name: cloneStamp(rec.name ?? rec.present ?? fallback),
  }
}

function cloneMeta(meta: SyncMetaState, fallback: Stamp): SyncMetaState {
  const entries: StampTable['entries'] = {}
  for (const [id, rec] of Object.entries(meta.stamps.entries)) {
    entries[id] = cloneEntryStampRecord(rec, fallback)
  }
  const tags: StampTable['tags'] = {}
  for (const [id, rec] of Object.entries(meta.stamps.tags)) {
    tags[id] = cloneTagStampRecord(rec, fallback)
  }
  return {
    tombstones: meta.tombstones.map(cloneTombstone),
    conflicts: meta.conflicts.map(cloneConflict),
    stamps: { entries, tags },
  }
}

function entryStampFromEntity(entry: OtpEntry, stamp: Stamp): StampTable['entries'][string] {
  const fields: Partial<Record<EntryStampField, Stamp>> = {}
  for (const f of ENTRY_STAMP_FIELDS) {
    if ((entry as unknown as Record<string, unknown>)[f] !== undefined) {
      fields[f] = cloneStamp(stamp)
    }
  }
  return { present: cloneStamp(stamp), fields }
}

function removeTargetTombstones(meta: SyncMetaState, conflict: ConflictRecord): void {
  const targetId = conflict.targetId
  meta.tombstones = meta.tombstones.filter(
    (t) => !(t.kind === conflict.kind && t.id === targetId),
  )
}

/**
 * 解决冲突并返回全新不可变对象（不修改入参）：
 * - 冲突记录标记 resolved=true、resolvedStamp=stamp；
 * - 仅 `field==='present' && side.value===null` 删除整个目标条目/标签并移除其 stamp 记录；
 * - `field==='present'` 选中非空侧：保留/恢复 side.value 对应实体，present 与全部存在字段盖 stamp，
 *   移除残留墓碑；条目 updatedAt=now，标签无时间戳；vault.updatedAt=now；
 * - 普通字段冲突：选中非空值写入字段并盖字段戳；选中 null 仅删除该字段并盖字段戳，
 *   条目 updatedAt=now、标签无时间戳，vault.updatedAt=now，绝不删除整个实体。
 */
export function resolveConflict(
  vault: Vault,
  meta: SyncMetaState,
  conflictId: string,
  pick: 0 | 1,
  stamp: Stamp,
  now: number,
): { vault: Vault; meta: SyncMetaState } {
  const conflictIndex = meta.conflicts.findIndex((c) => c.id === conflictId)
  if (conflictIndex === -1) throw new Error('合并冲突记录不存在')
  if (pick !== 0 && pick !== 1) throw new Error('无效的冲突解决选项')
  const source = meta.conflicts[conflictIndex]!
  const side = source.sides[pick]!

  const nextVault = cloneValue(vault)
  const nextMeta = cloneMeta(meta, stamp)
  const conflict = nextMeta.conflicts[conflictIndex]!
  conflict.resolved = true
  conflict.resolvedStamp = cloneStamp(stamp)

  const targetId = conflict.targetId
  const removeEntity = conflict.field === 'present' && side.value === null
  const keepPresent = conflict.field === 'present' && side.value !== null

  if (conflict.kind === 'entry') {
    if (removeEntity) {
      nextVault.entries = nextVault.entries.filter((e) => e.uuid !== targetId)
      delete nextMeta.stamps.entries[targetId]
    } else {
      removeTargetTombstones(nextMeta, conflict)
      const index = nextVault.entries.findIndex((e) => e.uuid === targetId)
      if (keepPresent) {
        const restored: OtpEntry = {
          ...(cloneValue(side.value) as OtpEntry),
          uuid: targetId,
          updatedAt: now,
        }
        if (index === -1) nextVault.entries.push(restored)
        else nextVault.entries[index] = restored
        nextMeta.stamps.entries[targetId] = entryStampFromEntity(restored, stamp)
      } else if (index !== -1) {
        const target = nextVault.entries[index]!
        const record = target as unknown as Record<string, unknown>
        if (side.value === null) delete record[conflict.field]
        else record[conflict.field] = cloneValue(side.value)
        target.updatedAt = now
        const rec = nextMeta.stamps.entries[targetId]
        if (rec) {
          rec.fields[conflict.field as EntryStampField] = cloneStamp(stamp)
        } else {
          nextMeta.stamps.entries[targetId] = {
            present: cloneStamp(stamp),
            fields: { [conflict.field as EntryStampField]: cloneStamp(stamp) },
          }
        }
      }
    }
  } else {
    if (removeEntity) {
      nextVault.tags = nextVault.tags.filter((t) => t.id !== targetId)
      delete nextMeta.stamps.tags[targetId]
    } else {
      removeTargetTombstones(nextMeta, conflict)
      const index = nextVault.tags.findIndex((t) => t.id === targetId)
      if (keepPresent) {
        const restored: Tag = {
          ...(cloneValue(side.value) as Tag),
          id: targetId,
        }
        if (index === -1) nextVault.tags.push(restored)
        else nextVault.tags[index] = restored
        nextMeta.stamps.tags[targetId] = {
          present: cloneStamp(stamp),
          name: cloneStamp(stamp),
        }
      } else if (index !== -1) {
        const target = nextVault.tags[index]!
        const record = target as unknown as Record<string, unknown>
        if (side.value === null) delete record[conflict.field]
        else record[conflict.field] = cloneValue(side.value)
        const rec = nextMeta.stamps.tags[targetId]
        if (rec) {
          rec.name = cloneStamp(stamp)
        } else {
          nextMeta.stamps.tags[targetId] = {
            present: cloneStamp(stamp),
            name: cloneStamp(stamp),
          }
        }
      }
    }
  }

  // 与 mergeState / localCommit 同一裁剪口径：未解决全保留，已解决按 (resolvedStamp, id) 保留最新 100 条
  nextMeta.conflicts = capResolvedConflicts(nextMeta.conflicts)
  nextVault.updatedAt = now
  return { vault: nextVault, meta: nextMeta }
}
