// packages/core/src/sync/versioned/conflictResolution.ts
// Task 3：冲突解决纯函数（spec §6.2 解决动作 / §7.1）
import type { Vault } from '../../model'
import type {
  ConflictRecord,
  EntryStampField,
  Stamp,
  StampTable,
  SyncMetaState,
  Tombstone,
} from './types'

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

function cloneEntryStampRecord(rec: StampTable['entries'][string]): StampTable['entries'][string] {
  const fields: Partial<Record<EntryStampField, Stamp>> = {}
  for (const [k, v] of Object.entries(rec.fields ?? {})) {
    if (v !== undefined) fields[k as EntryStampField] = cloneStamp(v)
  }
  return { present: cloneStamp(rec.present), fields }
}

function cloneTagStampRecord(rec: StampTable['tags'][string]): StampTable['tags'][string] {
  return { present: cloneStamp(rec.present), name: cloneStamp(rec.name) }
}

function cloneMeta(meta: SyncMetaState): SyncMetaState {
  const entries: StampTable['entries'] = {}
  for (const [id, rec] of Object.entries(meta.stamps.entries)) {
    entries[id] = cloneEntryStampRecord(rec)
  }
  const tags: StampTable['tags'] = {}
  for (const [id, rec] of Object.entries(meta.stamps.tags)) {
    tags[id] = cloneTagStampRecord(rec)
  }
  return {
    tombstones: meta.tombstones.map(cloneTombstone),
    conflicts: meta.conflicts.map(cloneConflict),
    stamps: { entries, tags },
  }
}

/**
 * 解决冲突并返回全新不可变对象（不修改入参）：
 * - 冲突记录标记 resolved=true、resolvedStamp=stamp；
 * - 选择侧为 present 冲突或值为 null：删除目标条目/标签并移除其 stamp 记录；
 * - 其余情况把选择侧值写入字段并盖字段戳（条目更新时间/vault.updatedAt=now；标签无时间戳）。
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
  const nextMeta = cloneMeta(meta)
  const conflict = nextMeta.conflicts[conflictIndex]!
  conflict.resolved = true
  conflict.resolvedStamp = cloneStamp(stamp)

  const targetId = conflict.targetId
  const remove = conflict.field === 'present' || side.value === null

  if (conflict.kind === 'entry') {
    if (remove) {
      nextVault.entries = nextVault.entries.filter((e) => e.uuid !== targetId)
      delete nextMeta.stamps.entries[targetId]
    } else {
      const target = nextVault.entries.find((e) => e.uuid === targetId)
      if (target) {
        ;(target as unknown as Record<string, unknown>)[conflict.field] = cloneValue(side.value)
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
    if (remove) {
      nextVault.tags = nextVault.tags.filter((t) => t.id !== targetId)
      delete nextMeta.stamps.tags[targetId]
    } else {
      const target = nextVault.tags.find((t) => t.id === targetId)
      if (target) {
        ;(target as unknown as Record<string, unknown>)[conflict.field] = cloneValue(side.value)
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

  nextVault.updatedAt = now
  return { vault: nextVault, meta: nextMeta }
}
