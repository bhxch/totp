// packages/core/src/sync/versioned/revisionDoc.ts
// Task 4：RevisionDoc 信封编解码、严格校验与云端 ref 编解码
import { createBackupEnvelope, openBackupEnvelope, type KdfProfile } from '../../backup/envelope'
import { canonicalJson } from '../../cloud/canonical'
import { validateVaultObject } from '../../storage/vaultStore'
import { compareStamp, normalizeSnapshot, sortTombstones } from './stamps'
import type { ConflictRecord, ConflictSide, RevisionDoc, Stamp, SyncMetaState } from './types'

export interface RefDoc {
  format: 1
  head: string
  updatedAt: number
}

const UTF8_ENCODER = new TextEncoder()
const UTF8_DECODER = new TextDecoder()

function fail(message: string): never {
  throw new Error(message)
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

function isNonEmptyString(x: unknown): x is string {
  return typeof x === 'string' && x.length > 0
}

/** 作为云端 key 片段/修订标识的安全字符串：非空、限长且不含路径分隔符、`..`、`%` 与控制字符 */
function isSafeId(x: unknown): x is string {
  if (typeof x !== 'string' || x.length === 0 || x.length > 256) return false
  if (x.includes('/') || x.includes('\\') || x.includes('..') || x.includes('%')) return false
  for (let i = 0; i < x.length; i++) {
    const code = x.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}

function isPositiveInt(x: unknown): x is number {
  return typeof x === 'number' && Number.isInteger(x) && x > 0
}

function isFiniteNumber(x: unknown): x is number {
  return typeof x === 'number' && Number.isFinite(x)
}

function validateStamp(x: unknown, label: string): asserts x is Stamp {
  if (!isRecord(x)) fail(`${label}无效`)
  const logicalTime = x.logicalTime
  if (
    typeof logicalTime !== 'number' ||
    !Number.isInteger(logicalTime) ||
    logicalTime < 0
  ) {
    fail(`${label} logicalTime 无效`)
  }
  if (typeof x.deviceId !== 'string') fail(`${label} deviceId 无效`)
}

function validateTombstone(x: unknown): void {
  if (!isRecord(x)) fail('修订墓碑无效')
  if (x.kind !== 'entry' && x.kind !== 'tag') fail('修订墓碑 kind 无效')
  if (!isNonEmptyString(x.id)) fail('修订墓碑 id 无效')
  validateStamp(x.stamp, '修订墓碑 stamp ')
}

function hasOwnDefined(x: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(x, key) && x[key] !== undefined
}

function validateConflictSide(x: unknown): void {
  if (!isRecord(x)) fail('修订冲突方无效')
  if (!hasOwnDefined(x, 'value')) fail('修订冲突方 value 缺失')
  validateStamp(x.stamp, '修订冲突方 stamp ')
}

function validateConflict(x: unknown): void {
  if (!isRecord(x)) fail('修订冲突无效')
  if (!isNonEmptyString(x.id)) fail('修订冲突 id 无效')
  if (x.kind !== 'entry' && x.kind !== 'tag') fail('修订冲突 kind 无效')
  if (!isNonEmptyString(x.targetId)) fail('修订冲突 targetId 无效')
  if (!isNonEmptyString(x.field)) fail('修订冲突 field 无效')
  if (!hasOwnDefined(x, 'base')) fail('修订冲突 base 缺失')
  const sides = x.sides
  if (!Array.isArray(sides) || sides.length !== 2) fail('修订冲突 sides 无效')
  validateConflictSide(sides[0])
  validateConflictSide(sides[1])
  if (compareSides(sides[0] as ConflictSide, sides[1] as ConflictSide) > 0) {
    fail('修订冲突 sides 须按 stamp 升序')
  }
  if (x.winner !== 0 && x.winner !== 1) fail('修订冲突 winner 无效')
  if (typeof x.resolved !== 'boolean') fail('修订冲突 resolved 无效')
  if (x.resolvedStamp !== null) validateStamp(x.resolvedStamp, '修订冲突 resolvedStamp ')
}

function validateEntryStampRecord(rec: unknown): void {
  if (!isRecord(rec)) fail('修订 stamps 条目记录无效')
  if (rec.present !== undefined) validateStamp(rec.present, '修订 stamps present ')
  if (rec.fields !== undefined) {
    if (!isRecord(rec.fields)) fail('修订 stamps fields 无效')
    for (const stamp of Object.values(rec.fields)) {
      if (stamp !== undefined) validateStamp(stamp, '修订 stamps 字段 ')
    }
  }
}

function validateTagStampRecord(rec: unknown): void {
  if (!isRecord(rec)) fail('修订 stamps 标签记录无效')
  if (rec.present !== undefined) validateStamp(rec.present, '修订 stamps present ')
  if (rec.name !== undefined) validateStamp(rec.name, '修订 stamps name ')
}

/** stamps 允许缺省或部分缺省（旧修订迁移兼容，由 normalizeSnapshot 用文档 stamp 补齐） */
function validateStamps(x: unknown): void {
  if (x === undefined) return
  if (!isRecord(x)) fail('修订 stamps 无效')
  const entries = x.entries
  if (entries !== undefined) {
    if (!isRecord(entries)) fail('修订 stamps entries 无效')
    for (const rec of Object.values(entries)) validateEntryStampRecord(rec)
  }
  const tags = x.tags
  if (tags !== undefined) {
    if (!isRecord(tags)) fail('修订 stamps tags 无效')
    for (const rec of Object.values(tags)) validateTagStampRecord(rec)
  }
}

/** 校验同步元数据（墓碑 / 冲突 / stamps）形状 */
export function validateSyncMetaState(x: unknown): asserts x is SyncMetaState {
  if (!isRecord(x)) fail('同步元数据无效')
  const tombstones = x.tombstones
  if (!Array.isArray(tombstones)) fail('同步元数据 tombstones 无效')
  tombstones.forEach(validateTombstone)
  const conflicts = x.conflicts
  if (!Array.isArray(conflicts)) fail('同步元数据 conflicts 无效')
  conflicts.forEach(validateConflict)
  validateStamps(x.stamps)
}

function validateParents(x: unknown, selfId: string): asserts x is string[] {
  if (!Array.isArray(x)) fail('修订 parents 无效')
  for (let i = 0; i < x.length; i++) {
    const parent = x[i]
    if (!isSafeId(parent)) fail('修订 parents 无效')
    if (parent === selfId) fail('修订 parents 不得包含自身')
    if (i > 0 && !((x[i - 1] as string) < parent)) fail('修订 parents 须去重并升序')
  }
}

export function validateRevisionDoc(x: unknown, expectedId?: string): asserts x is RevisionDoc {
  if (!isRecord(x)) fail('修订文档格式无效')
  if (x.format !== 1) fail('不支持的修订格式')
  const id = x.id
  if (!isSafeId(id)) fail('修订 ID 无效')
  if (expectedId !== undefined && id !== expectedId) fail(`修订 ID 不匹配：期望 ${expectedId}`)
  validateParents(x.parents, id)
  if (!isNonEmptyString(x.deviceId)) fail('修订 deviceId 无效')
  if (!isPositiveInt(x.generation)) fail('修订 generation 无效')
  if (!isPositiveInt(x.logicalTime)) fail('修订 logicalTime 无效')
  if (!isFiniteNumber(x.createdAt)) fail('修订 createdAt 无效')
  try {
    validateVaultObject(x.vault)
  } catch {
    fail('修订 vault 无效：vault corrupted')
  }
  validateSyncMetaState(x)
}

export async function encodeRevisionDoc(
  doc: RevisionDoc,
  password: string,
  profile: KdfProfile,
): Promise<Uint8Array> {
  validateRevisionDoc(doc)
  const envelope = await createBackupEnvelope(JSON.stringify(doc), password, profile)
  return UTF8_ENCODER.encode(JSON.stringify(envelope))
}

function compareString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function compareConflicts(a: ConflictRecord, b: ConflictRecord): number {
  return compareString(a.id, b.id) || compareString(canonicalJson(a), canonicalJson(b))
}

function compareSides(a: ConflictSide, b: ConflictSide): number {
  return compareStamp(a.stamp, b.stamp) || compareString(canonicalJson(a.value), canonicalJson(b.value))
}

const ZERO_STAMP: Stamp = { logicalTime: 0, deviceId: '' }

/** 规范化修订文档：用文档 stamp 补齐缺失 stamps、剔除 vault.rev、克隆并排序元数据 */
export function normalizeRevisionDoc(doc: RevisionDoc): RevisionDoc {
  const snapshot = normalizeSnapshot(doc, { logicalTime: doc.logicalTime, deviceId: doc.deviceId })
  return {
    format: 1,
    id: doc.id,
    parents: [...doc.parents],
    deviceId: doc.deviceId,
    generation: doc.generation,
    logicalTime: doc.logicalTime,
    createdAt: doc.createdAt,
    vault: snapshot.vault,
    tombstones: sortTombstones(snapshot.tombstones),
    conflicts: [...snapshot.conflicts].sort(compareConflicts),
    stamps: snapshot.stamps,
  }
}

/** 规范化同步元数据：补全 stamps 记录结构（缺省戳回退零戳）、克隆并排序墓碑/冲突 */
export function normalizeSyncMetaState(meta: SyncMetaState): SyncMetaState {
  const snapshot = normalizeSnapshot(
    {
      vault: { version: 2, entries: [], tags: [], updatedAt: 0 },
      tombstones: meta.tombstones,
      conflicts: meta.conflicts,
      stamps: meta.stamps,
    },
    ZERO_STAMP,
  )
  return {
    tombstones: sortTombstones(snapshot.tombstones),
    conflicts: [...snapshot.conflicts].sort(compareConflicts),
    stamps: snapshot.stamps,
  }
}

export async function decodeRevisionDoc(
  bytes: Uint8Array,
  password: string,
  expectedId?: string,
): Promise<RevisionDoc> {
  let envelope: unknown
  try {
    envelope = JSON.parse(UTF8_DECODER.decode(bytes))
  } catch {
    throw new Error('修订信封格式无效')
  }
  const plaintext = await openBackupEnvelope(envelope, password)
  let parsed: unknown
  try {
    parsed = JSON.parse(plaintext)
  } catch {
    throw new Error('修订文档 JSON 无效')
  }
  try {
    validateRevisionDoc(parsed, expectedId)
  } catch (err) {
    throw new Error(`修订文档无效：${(err as Error).message}`)
  }
  return normalizeRevisionDoc(parsed)
}

export function serializeRef(head: string, updatedAt: number): Uint8Array {
  // ref updatedAt 为毫秒整数（parseRef 严格校验）：小数向下取整；负数/非有限/NaN 归一 0，确保可往返
  const ts = Number.isFinite(updatedAt) && updatedAt > 0 ? Math.floor(updatedAt) : 0
  return UTF8_ENCODER.encode(JSON.stringify({ format: 1, head, updatedAt: ts }))
}

/** 解析 `refs/<deviceId>.json`；任何畸形输入返回 null，绝不抛错，忽略额外字段（限长拒绝超大对象）；
 *  updatedAt 须为非负整数（毫秒时间戳，拒绝小数/负数/非有限/-0 归一 0） */
export function parseRef(bytes: Uint8Array): RefDoc | null {
  if (!(bytes instanceof Uint8Array) || bytes.length > 4096) return null
  try {
    const parsed: unknown = JSON.parse(UTF8_DECODER.decode(bytes))
    if (!isRecord(parsed)) return null
    if (parsed.format !== 1) return null
    const head = parsed.head
    if (!isSafeId(head)) return null
    const updatedAt = parsed.updatedAt
    if (typeof updatedAt !== 'number' || !Number.isInteger(updatedAt) || updatedAt < 0) return null
    // updatedAt 为毫秒时间戳（非负整数）；-0 归一为 0，保证解析结果确定且可规范序列化
    return { format: 1, head, updatedAt: updatedAt === 0 ? 0 : updatedAt }
  } catch {
    return null
  }
}
