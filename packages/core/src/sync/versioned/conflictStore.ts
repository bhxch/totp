// packages/core/src/sync/versioned/conflictStore.ts
/** 版本化（v2）字段级冲突记录本地镜像持久化（Task 15）：
 *  - 单键存 VersionedConflictEntry[]（带 sourceId，多源隔离），key 'versionedMergeConflicts'；
 *  - 记录含冲突两侧值（可能为整条目秘密），seal 语义同 legacy conflictStore/cloud syncState：
 *    启用库加密时宿主注入 DEK seal 加密落盘，seal 缺省=明文库场景明文落盘；
 *  - 损坏/换 DEK/形态不符 → 回落空列表（不抛错阻断同步，下轮同步重建）；
 *  - 逐条校验：单条坏记录逐条丢弃，不报废整份账本；
 *  - 上限：未裁决记录全量保留，已裁决保留最新 VERSIONED_CONFLICTS_RESOLVED_MAX（100）条；
 *    输出按 (sourceId, record.id) 确定性排序，同一集合不同输入顺序落盘一致。 */
import type { Seal } from '../../cloud/syncState'
import type { StorageAdapter } from '../../storage/adapter'
import { RESOLVED_CONFLICT_CAP, compareStamp } from './stamps'
import type { ConflictRecord, ConflictSide, Stamp } from './types'

export const VERSIONED_CONFLICTS_KEY = 'versionedMergeConflicts'

/** 已裁决记录保留上限（与 core mergeState / localCommit / resolveConflict 的 RESOLVED_CONFLICT_CAP 同口径） */
export const VERSIONED_CONFLICTS_RESOLVED_MAX = RESOLVED_CONFLICT_CAP

export interface VersionedConflictEntry {
  sourceId: string
  record: ConflictRecord
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

function isNonEmptyString(x: unknown): x is string {
  return typeof x === 'string' && x.length > 0
}

function isStamp(x: unknown): x is Stamp {
  if (!isRecord(x)) return false
  const logicalTime = x.logicalTime
  return typeof logicalTime === 'number' && Number.isInteger(logicalTime) && logicalTime >= 0 && typeof x.deviceId === 'string'
}

function isConflictSide(x: unknown): x is ConflictSide {
  return isRecord(x) && Object.prototype.hasOwnProperty.call(x, 'value') && isStamp(x.stamp)
}

function isConflictRecord(x: unknown): x is ConflictRecord {
  if (!isRecord(x)) return false
  if (!isNonEmptyString(x.id) || (x.kind !== 'entry' && x.kind !== 'tag')) return false
  if (!isNonEmptyString(x.targetId) || !isNonEmptyString(x.field)) return false
  if (!Object.prototype.hasOwnProperty.call(x, 'base')) return false
  if (!Array.isArray(x.sides) || x.sides.length !== 2) return false
  if (!isConflictSide(x.sides[0]) || !isConflictSide(x.sides[1])) return false
  if (x.winner !== 0 && x.winner !== 1) return false
  if (typeof x.resolved !== 'boolean') return false
  return x.resolvedStamp === null || isStamp(x.resolvedStamp)
}

function isVersionedConflictEntry(x: unknown): x is VersionedConflictEntry {
  return isRecord(x) && isNonEmptyString(x.sourceId) && isConflictRecord(x.record)
}

function compareString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function compareEntry(a: VersionedConflictEntry, b: VersionedConflictEntry): number {
  return compareString(a.sourceId, b.sourceId) || compareString(a.record.id, b.record.id)
}

const ZERO_STAMP: Stamp = { logicalTime: 0, deviceId: '' }

function compareResolved(a: VersionedConflictEntry, b: VersionedConflictEntry): number {
  return (
    compareStamp(a.record.resolvedStamp ?? ZERO_STAMP, b.record.resolvedStamp ?? ZERO_STAMP) ||
    compareEntry(a, b)
  )
}

/** 去重（同 sourceId+record.id 后者覆盖）、裁剪已裁决超限（保留最新 100）并确定性排序；
 *  不修改入参，返回新数组（元素引用不复制）。 */
export function normalizeVersionedConflictEntries(
  list: readonly VersionedConflictEntry[],
): VersionedConflictEntry[] {
  const byKey = new Map<string, VersionedConflictEntry>()
  for (const e of list) byKey.set(`${e.sourceId}\u0000${e.record.id}`, e)
  const entries = [...byKey.values()]
  const unresolved = entries.filter((e) => !e.record.resolved)
  const resolved = entries.filter((e) => e.record.resolved).sort(compareResolved)
  const keptResolved =
    resolved.length > VERSIONED_CONFLICTS_RESOLVED_MAX
      ? resolved.slice(resolved.length - VERSIONED_CONFLICTS_RESOLVED_MAX)
      : resolved
  return [...unresolved, ...keptResolved].sort(compareEntry)
}

export async function loadVersionedConflictEntries(
  adapter: StorageAdapter,
  seal?: Seal,
): Promise<VersionedConflictEntry[]> {
  let raw: string | null = null
  try {
    raw = await adapter.get(VERSIONED_CONFLICTS_KEY)
  } catch {
    return []
  }
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(seal ? await seal.unseal(raw) : raw)
    if (!Array.isArray(parsed)) return []
    return normalizeVersionedConflictEntries(parsed.filter(isVersionedConflictEntry))
  } catch {
    return [] // 换 DEK/损坏：回落空列表，不抛错阻断同步
  }
}

export async function saveVersionedConflictEntries(
  adapter: StorageAdapter,
  list: readonly VersionedConflictEntry[],
  seal?: Seal,
): Promise<void> {
  const plain = JSON.stringify(normalizeVersionedConflictEntries(list))
  await adapter.set(VERSIONED_CONFLICTS_KEY, seal ? await seal.seal(plain) : plain)
}
