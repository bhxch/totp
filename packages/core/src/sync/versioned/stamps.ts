// packages/core/src/sync/versioned/stamps.ts
// Task 1：stamp 全序、墓碑排序、元数据规范化与冲突身份
import type { OtpEntry, Vault } from '../../model'
import { canonicalJson, sha256Hex } from '../../cloud/canonical'
import {
  ENTRY_SEMANTIC_FIELDS,
  type EntryStampField,
  type Stamp,
  type StampTable,
  type SyncMetaState,
  type SyncSnapshot,
  type TargetKind,
  type Tombstone,
} from './types'

const SYSTEM_ENTRY_FIELDS = ['order', 'createdAt', 'updatedAt'] as const
const ENTRY_STAMP_FIELDS: readonly EntryStampField[] = [...ENTRY_SEMANTIC_FIELDS, ...SYSTEM_ENTRY_FIELDS]

function compareString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function cloneStamp(s: Stamp): Stamp {
  return { logicalTime: s.logicalTime, deviceId: s.deviceId }
}

/** logicalTime 升序，再 deviceId 字典序升序 */
export function compareStamp(a: Stamp, b: Stamp): number {
  return a.logicalTime - b.logicalTime || compareString(a.deviceId, b.deviceId)
}

export function maxStamp(a: Stamp | null | undefined, b: Stamp | null | undefined): Stamp | null {
  if (a == null) return b ?? null
  if (b == null) return a
  return compareStamp(a, b) >= 0 ? a : b
}

/** 返回新数组：按 (kind, id, stamp) 确定性排序，不修改输入 */
export function sortTombstones(list: readonly Tombstone[]): Tombstone[] {
  return [...list].sort(
    (a, b) => compareString(a.kind, b.kind) || compareString(a.id, b.id) || compareStamp(a.stamp, b.stamp),
  )
}

/** 元数据规范化字符串：墓碑/冲突排序后 canonicalJson（键序无关） */
export function canonicalMeta(meta: SyncMetaState): string {
  const conflicts = [...(meta.conflicts ?? [])].sort(
    (a, b) => compareString(a.id, b.id) || compareString(canonicalJson(a), canonicalJson(b)),
  )
  const stamps: StampTable = meta.stamps ?? { entries: {}, tags: {} }
  return canonicalJson({
    tombstones: sortTombstones(meta.tombstones ?? []),
    conflicts,
    stamps,
  })
}

export function emptyMeta(): SyncMetaState {
  return { tombstones: [], conflicts: [], stamps: { entries: {}, tags: {} } }
}

function presentEntryFields(entry: OtpEntry): EntryStampField[] {
  return ENTRY_STAMP_FIELDS.filter((f) => entry[f] !== undefined)
}

export function stripVaultRev(vault: Vault): Vault {
  const { rev: _rev, ...rest } = vault
  return rest
}

/** 用同一 stamp 覆盖快照内全部存在字段与标签 name；剔除顶层 rev，不修改输入 */
export function snapshotFromVault(vault: Vault, stamp: Stamp): SyncSnapshot {
  const entries: StampTable['entries'] = {}
  const tags: StampTable['tags'] = {}
  for (const entry of vault.entries) {
    const fields: Partial<Record<EntryStampField, Stamp>> = {}
    for (const f of presentEntryFields(entry)) fields[f] = cloneStamp(stamp)
    entries[entry.uuid] = { present: cloneStamp(stamp), fields }
  }
  for (const tag of vault.tags) {
    tags[tag.id] = { present: cloneStamp(stamp), name: cloneStamp(stamp) }
  }
  return {
    vault: stripVaultRev(vault),
    tombstones: [],
    conflicts: [],
    stamps: { entries, tags },
  }
}

/**
 * 用 fallback 补齐缺失的条目/标签 present 与存在字段 stamp；保留已有 stamp，
 * 返回全新对象与拷贝，不修改输入（兼容旧修订/缺省 stamps 的运行时形态）。
 */
export function normalizeSnapshot(s: SyncSnapshot, fallback: Stamp): SyncSnapshot {
  const srcStamps = (s.stamps ?? { entries: {}, tags: {} }) as StampTable
  const entries: StampTable['entries'] = {}
  for (const [id, raw] of Object.entries(srcStamps.entries ?? {})) {
    const rec = raw as Partial<(typeof srcStamps.entries)[string]> | undefined
    const fields: Partial<Record<EntryStampField, Stamp>> = {}
    for (const [f, st] of Object.entries(rec?.fields ?? {})) {
      if (st !== undefined) fields[f as EntryStampField] = cloneStamp(st)
    }
    entries[id] = {
      present: cloneStamp(rec?.present ?? fallback),
      fields,
    }
  }
  for (const entry of s.vault.entries) {
    let rec = entries[entry.uuid]
    if (!rec) {
      rec = { present: cloneStamp(fallback), fields: {} }
      entries[entry.uuid] = rec
    }
    for (const f of presentEntryFields(entry)) {
      if (rec.fields[f] === undefined) rec.fields[f] = cloneStamp(fallback)
    }
  }

  const tags: StampTable['tags'] = {}
  for (const [id, raw] of Object.entries(srcStamps.tags ?? {})) {
    const rec = raw as Partial<(typeof srcStamps.tags)[string]> | undefined
    tags[id] = {
      present: cloneStamp(rec?.present ?? fallback),
      name: cloneStamp(rec?.name ?? fallback),
    }
  }
  for (const tag of s.vault.tags) {
    let rec = tags[tag.id]
    if (!rec) {
      rec = { present: cloneStamp(fallback), name: cloneStamp(fallback) }
      tags[tag.id] = rec
    }
  }

  return {
    vault: s.vault,
    tombstones: s.tombstones ? [...s.tombstones] : [],
    conflicts: s.conflicts ? [...s.conflicts] : [],
    stamps: { entries, tags },
  }
}

/** 冲突确定性身份：kind + targetId + field + 按 compareStamp 升序的双方 stamp 哈希 */
export async function makeConflictId(
  kind: TargetKind,
  targetId: string,
  field: string,
  sideStamps: readonly [Stamp, Stamp],
): Promise<string> {
  const sides = [...sideStamps].sort(compareStamp).map(cloneStamp)
  return sha256Hex(canonicalJson({ kind, targetId, field, sides }))
}
