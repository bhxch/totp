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
 * mergeState 为同步纯函数，不能 await crypto.subtle，故复用 sha256HexSync 与同一 hash 口径。
 * 双方 stamp 完全相等且提供了 sideValues 时，按 canonicalJson(value) 升序决胜（与 mergeState 的
 * conflict sides 排序口径一致），保证参数交换得到同一排序与同一 id；未提供 sideValues 时等价。
 * 注意哈希仍只覆盖排序后的双方 stamp（设计 A-11 口径），值决胜仅影响确定性排序。
 */
export function makeConflictIdSync(
  kind: TargetKind,
  targetId: string,
  field: string,
  sideStamps: readonly [Stamp, Stamp],
  sideValues?: readonly [unknown, unknown],
): string {
  const pairs = sideStamps.map((stamp, i) => ({
    stamp: cloneStamp(stamp),
    value: sideValues === undefined ? null : (sideValues[i] ?? null),
  }))
  pairs.sort((a, b) => compareStamp(a.stamp, b.stamp) || compareString(canonicalJson(a.value), canonicalJson(b.value)))
  return sha256HexSync(canonicalJson({ kind, targetId, field, sides: pairs.map((p) => p.stamp) }))
}

/** 冲突确定性身份：kind + targetId + field + 按 compareStamp 升序的双方 stamp 哈希（可选等戳值决胜） */
export async function makeConflictId(
  kind: TargetKind,
  targetId: string,
  field: string,
  sideStamps: readonly [Stamp, Stamp],
  sideValues?: readonly [unknown, unknown],
): Promise<string> {
  return makeConflictIdSync(kind, targetId, field, sideStamps, sideValues)
}
