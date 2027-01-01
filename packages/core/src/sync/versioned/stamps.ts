// packages/core/src/sync/versioned/stamps.ts
// Task 1：stamp 全序、墓碑排序、元数据规范化与冲突身份
import type { OtpEntry, Vault } from '../../model'
import { canonicalJson, sha256HexSync } from '../../cloud/canonical'
import {
  ENTRY_SEMANTIC_FIELDS,
  type ConflictRecord,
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

/** logicalTime 升序，再 deviceId 字典序升序 */
export function compareStamp(a: Stamp, b: Stamp): number {
  return a.logicalTime - b.logicalTime || compareString(a.deviceId, b.deviceId)
}

export function maxStamp(a: Stamp | null | undefined, b: Stamp | null | undefined): Stamp | null {
  if (a == null) return b ? cloneStamp(b) : null
  if (b == null) return cloneStamp(a)
  return cloneStamp(compareStamp(a, b) >= 0 ? a : b)
}

/** 返回克隆后的新数组：按 (kind, id, stamp) 确定性排序，不修改输入、不共享元素引用 */
export function sortTombstones(list: readonly Tombstone[]): Tombstone[] {
  return list
    .map(cloneTombstone)
    .sort((a, b) => compareString(a.kind, b.kind) || compareString(a.id, b.id) || compareStamp(a.stamp, b.stamp))
}

/** 已解决冲突记录保留上限（未解决记录不裁剪）：mergeState / localCommit / resolveConflict 共用同一口径。 */
export const RESOLVED_CONFLICT_CAP = 100

/** 已解决冲突裁剪排序：resolvedStamp 升序（null 视为最旧），同戳按 id 字典序升序。 */
export function compareConflictForCap(a: ConflictRecord, b: ConflictRecord): number {
  let cmp: number
  if (a.resolvedStamp && b.resolvedStamp) cmp = compareStamp(a.resolvedStamp, b.resolvedStamp)
  else if (a.resolvedStamp) cmp = 1
  else if (b.resolvedStamp) cmp = -1
  else cmp = 0
  return cmp || compareString(a.id, b.id)
}

/**
 * 统一已解决冲突裁剪：未解决记录全部保留；已解决按 (resolvedStamp, id) 保留最新 RESOLVED_CONFLICT_CAP 条。
 * 未超限时返回原顺序副本（不修改入参）；超限时返回 [未解决(原顺序), 保留的已解决(裁剪序)]，
 * 调用方可再按各自输出顺序排序。mergeState / localCommit collectConflicts / resolveConflict 复用。
 */
export function capResolvedConflicts<T extends ConflictRecord>(list: readonly T[]): T[] {
  const resolved = list.filter((c) => c.resolved)
  if (resolved.length <= RESOLVED_CONFLICT_CAP) return [...list]
  const unresolved = list.filter((c) => !c.resolved)
  resolved.sort(compareConflictForCap)
  return [...unresolved, ...resolved.slice(resolved.length - RESOLVED_CONFLICT_CAP)]
}

function canonicalStampTable(stamps: StampTable | undefined): StampTable {
  return { entries: stamps?.entries ?? {}, tags: stamps?.tags ?? {} }
}

/** 元数据规范化字符串：墓碑/冲突排序后 canonicalJson（键序无关），stamps 子表缺省回退空表 */
export function canonicalMeta(meta: SyncMetaState): string {
  const conflicts = [...(meta.conflicts ?? [])].sort(
    (a, b) => compareString(a.id, b.id) || compareString(canonicalJson(a), canonicalJson(b)),
  )
  return canonicalJson({
    tombstones: sortTombstones(meta.tombstones ?? []),
    conflicts,
    stamps: canonicalStampTable(meta.stamps),
  })
}

export function emptyMeta(): SyncMetaState {
  return { tombstones: [], conflicts: [], stamps: { entries: {}, tags: {} } }
}

function presentEntryFields(entry: OtpEntry): EntryStampField[] {
  return ENTRY_STAMP_FIELDS.filter((f) => entry[f] !== undefined)
}

/** 剔除顶层 rev 并克隆条目/标签，返回独立的新 Vault（不修改输入） */
export function stripVaultRev(vault: Vault): Vault {
  const { rev: _rev, ...rest } = vault
  return {
    ...rest,
    entries: cloneValue(rest.entries),
    tags: cloneValue(rest.tags),
  }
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
    vault: stripVaultRev(s.vault),
    tombstones: (s.tombstones ?? []).map(cloneTombstone),
    conflicts: (s.conflicts ?? []).map(cloneConflict),
    stamps: { entries, tags },
  }
}

/**
 * 冲突确定性身份（同步版）：kind + targetId + field + 按 compareStamp 升序的双方 stamp 哈希。
 * 按设计 A-11 仅哈希排序后的双方 stamp（不含值）；等戳时 sides 的 canonicalJson(value) 排序决胜由
 * mergeState 负责，不改变冲突 id 口径。mergeState 为同步纯函数，不能 await crypto.subtle，
 * 故复用 sha256HexSync 与同一 hash 口径。
 */
export function makeConflictIdSync(
  kind: TargetKind,
  targetId: string,
  field: string,
  sideStamps: readonly [Stamp, Stamp],
): string {
  const sides = [...sideStamps].sort(compareStamp).map(cloneStamp)
  return sha256HexSync(canonicalJson({ kind, targetId, field, sides }))
}

/** 冲突确定性身份：kind + targetId + field + 按 compareStamp 升序的双方 stamp 哈希（设计 A-11） */
export async function makeConflictId(
  kind: TargetKind,
  targetId: string,
  field: string,
  sideStamps: readonly [Stamp, Stamp],
): Promise<string> {
  return makeConflictIdSync(kind, targetId, field, sideStamps)
}
