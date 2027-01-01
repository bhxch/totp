// packages/core/src/sync/versioned/mergeState.ts
// Task 2：纯函数字段级三方合并 mergeState（spec §7.3 / 测试设计 A-01..A-11 / INV-8 / INV-9）
import type { OtpEntry, Tag, Vault } from '../../model'
import { canonicalJson } from '../../cloud/canonical'
import {
  ENTRY_SEMANTIC_FIELDS,
  type ConflictRecord,
  type EntryStampField,
  type RevisionDoc,
  type Stamp,
  type StampTable,
  type SyncSnapshot,
  type TargetKind,
  type Tombstone,
} from './types'
import {
  compareStamp,
  makeConflictIdSync,
  maxStamp,
  normalizeSnapshot,
  sortTombstones,
  stripVaultRev,
} from './stamps'

export interface MergeStateResult {
  snapshot: SyncSnapshot
  createdConflicts: ConflictRecord[]
  /** base===null 时为 true（降级两方合并）；base 为非空快照时为 false（附加可观测标记） */
  degraded?: boolean
}

type EntryStampRecord = StampTable['entries'][string]
type TagStampRecord = StampTable['tags'][string]

const ZERO_STAMP: Stamp = { logicalTime: 0, deviceId: '' }
const RESOLVED_CONFLICT_CAP = 100

function compareString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function cloneStamp(s: Stamp): Stamp {
  return { logicalTime: s.logicalTime, deviceId: s.deviceId }
}

/** 深拷贝并剔除对象中的 undefined 键（数组元素递归），保证输出 JSON 干净、不共享引用 */
function cloneClean<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => cloneClean(v)) as unknown as T
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) out[k] = cloneClean(v)
    }
    return out as T
  }
  return value
}

function normVal(value: unknown): unknown {
  return value === undefined ? null : value
}

function equalValue(a: unknown, b: unknown): boolean {
  return canonicalJson(normVal(a)) === canonicalJson(normVal(b))
}

function pickEqualValue(a: unknown, b: unknown): unknown {
  return a !== undefined ? a : b
}

function cloneConflictRecord(c: ConflictRecord): ConflictRecord {
  return {
    id: c.id,
    kind: c.kind,
    targetId: c.targetId,
    field: c.field,
    base: cloneClean(c.base),
    sides: [
      { value: cloneClean(c.sides[0].value), stamp: cloneStamp(c.sides[0].stamp) },
      { value: cloneClean(c.sides[1].value), stamp: cloneStamp(c.sides[1].stamp) },
    ],
    winner: c.winner,
    resolved: c.resolved,
    resolvedStamp: c.resolvedStamp ? cloneStamp(c.resolvedStamp) : null,
  }
}

interface RawSide {
  value: unknown
  raw: unknown
  stamp: Stamp
  origin?: 'present' | 'deleted'
}

function compareRawSide(a: RawSide, b: RawSide): number {
  return compareStamp(a.stamp, b.stamp) || compareString(canonicalJson(a.value), canonicalJson(b.value))
}

function sortSides(sides: [RawSide, RawSide]): [RawSide, RawSide] {
  return [...sides].sort(compareRawSide) as [RawSide, RawSide]
}

function makeConflictRecord(
  kind: TargetKind,
  targetId: string,
  field: string,
  baseValue: unknown,
  sides: [RawSide, RawSide],
  winner: 0 | 1,
): ConflictRecord {
  const [s0, s1] = sides
  const id = makeConflictIdSync(kind, targetId, field, [s0.stamp, s1.stamp], [s0.value, s1.value])
  return {
    id,
    kind,
    targetId,
    field,
    base: cloneClean(normVal(baseValue)),
    sides: [
      { value: cloneClean(normVal(s0.value)), stamp: cloneStamp(s0.stamp) },
      { value: cloneClean(normVal(s1.value)), stamp: cloneStamp(s1.stamp) },
    ],
    winner,
    resolved: false,
    resolvedStamp: null,
  }
}

function makePresentConflict(
  kind: TargetKind,
  targetId: string,
  baseEntity: unknown,
  presentEntity: unknown,
  presentStamp: Stamp,
  deletedStamp: Stamp,
  winnerIsPresent: boolean,
): ConflictRecord {
  const sides: [RawSide, RawSide] = [
    { value: presentEntity, raw: presentEntity, stamp: presentStamp, origin: 'present' },
    { value: null, raw: null, stamp: deletedStamp, origin: 'deleted' },
  ]
  const sorted = sortSides(sides)
  const winnerOrigin = winnerIsPresent ? 'present' : 'deleted'
  const winner: 0 | 1 = sorted[0]!.origin === winnerOrigin ? 0 : 1
  return makeConflictRecord(kind, targetId, 'present', baseEntity, sorted, winner)
}

interface SemanticMerge {
  value: unknown
  stamp: Stamp
  conflictBase: unknown
  conflictSides: [RawSide, RawSide] | null
}

function mergeSemanticValue(
  baseVal: unknown,
  aVal: unknown,
  bVal: unknown,
  aStamp: Stamp,
  bStamp: Stamp,
): SemanticMerge {
  if (equalValue(aVal, bVal)) {
    return {
      value: pickEqualValue(aVal, bVal),
      stamp: cloneStamp(maxStamp(aStamp, bStamp)!),
      conflictBase: null,
      conflictSides: null,
    }
  }
  if (equalValue(aVal, baseVal)) {
    return { value: bVal, stamp: cloneStamp(bStamp), conflictBase: null, conflictSides: null }
  }
  if (equalValue(bVal, baseVal)) {
    return { value: aVal, stamp: cloneStamp(aStamp), conflictBase: null, conflictSides: null }
  }
  // 双方相对 base 改成不同值：按 stamp 全序（相等时按 canonicalJson(value)）排序，后者为胜者
  const sorted = sortSides([
    { value: normVal(aVal), raw: aVal, stamp: aStamp },
    { value: normVal(bVal), raw: bVal, stamp: bStamp },
  ])
  const winner = sorted[1]!
  return {
    value: winner.raw,
    stamp: cloneStamp(winner.stamp),
    conflictBase: baseVal,
    conflictSides: sorted,
  }
}

function asTagSet(value: unknown): Set<string> {
  return new Set(Array.isArray(value) ? (value as string[]) : [])
}

function sameTagSet(a: unknown, b: unknown): boolean {
  const sa = asTagSet(a)
  const sb = asTagSet(b)
  if (sa.size !== sb.size) return false
  for (const el of sa) if (!sb.has(el)) return false
  return true
}

/** 删/改对撞仅按语义字段判断修改：系统字段(order/createdAt/updatedAt)与 tagIds 顺序差异不算修改 */
function entrySemanticModified(baseEntry: OtpEntry, sideEntry: OtpEntry): boolean {
  const baseRec = baseEntry as unknown as Record<string, unknown>
  const sideRec = sideEntry as unknown as Record<string, unknown>
  for (const f of ENTRY_SEMANTIC_FIELDS) {
    if (f === 'tagIds') {
      if (!sameTagSet(baseRec[f], sideRec[f])) return true
    } else if (!equalValue(baseRec[f], sideRec[f])) {
      return true
    }
  }
  return false
}

function tagModified(baseTag: Tag, sideTag: Tag): boolean {
  return !equalValue(baseTag.name, sideTag.name)
}

function finiteOrder(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** 输出条目清理：剔除 undefined（cloneClean）与显式 null 字段（null 与缺失等价），并有限化 order */
function cloneEntryForOutput(entry: OtpEntry): OtpEntry {
  const out = cloneClean(entry) as unknown as Record<string, unknown>
  for (const [k, v] of Object.entries(out)) if (v === null) delete out[k]
  out.order = finiteOrder(out.order)
  return out as unknown as OtpEntry
}

function cloneTagForOutput(tag: Tag): Tag {
  const out = cloneClean(tag) as unknown as Record<string, unknown>
  if (out.name === null) delete out.name
  return out as unknown as Tag
}

/** tagIds 集合三方合并：双方不同元素的新增/移除均保留（Ruling A-04(b)/主设计 §7.3.4：
 *  删 t0 + 增 t1 得 t1 且不记 RC）；base 缺失的元素由一侧新增即保留（add survives）；
 *  base 含元素而一侧删除则删除传播（另一侧未动）；结果按字典序排序保证参数交换对称。 */
function mergeTagIds(baseVal: unknown, aVal: unknown, bVal: unknown): string[] {
  const baseSet = asTagSet(baseVal)
  const aSet = asTagSet(aVal)
  const bSet = asTagSet(bVal)
  const out = new Set<string>()
  for (const el of new Set([...baseSet, ...aSet, ...bSet])) {
    const inA = aSet.has(el)
    const inB = bSet.has(el)
    if (inA && inB) out.add(el)
    else if (!inA && !inB) continue
    else if (!baseSet.has(el)) out.add(el) // 新增保留
    // base 有而一侧移除 → 删除获胜
  }
  return [...out].sort(compareString)
}

function pickByStamp(
  aVal: number,
  bVal: number,
  aStamp: Stamp,
  bStamp: Stamp,
): { value: number; stamp: Stamp } {
  const cmp = compareStamp(aStamp, bStamp)
  if (cmp > 0) return { value: aVal, stamp: cloneStamp(aStamp) }
  if (cmp < 0) return { value: bVal, stamp: cloneStamp(bStamp) }
  // 戳完全相同时按数值较大者确定性 tie-break（交换参数结果一致）
  return aVal >= bVal
    ? { value: aVal, stamp: cloneStamp(aStamp) }
    : { value: bVal, stamp: cloneStamp(bStamp) }
}

function mergeNumberExtremum(
  mode: 'max' | 'min',
  aVal: number | undefined,
  bVal: number | undefined,
  aStamp: Stamp,
  bStamp: Stamp,
): { value: number; stamp: Stamp } | null {
  const aDef = typeof aVal === 'number' && Number.isFinite(aVal)
  const bDef = typeof bVal === 'number' && Number.isFinite(bVal)
  if (!aDef && !bDef) return null
  if (aDef && !bDef) return { value: aVal as number, stamp: cloneStamp(aStamp) }
  if (!aDef && bDef) return { value: bVal as number, stamp: cloneStamp(bStamp) }
  const av = aVal as number
  const bv = bVal as number
  // 仅一方有定义值时采用该侧戳；双方都有值时值按 max/min 合并，系统字段永不冲突，
  // stamp 取双方字段戳的全序较大者（与等值分支一致）
  const value = mode === 'max' ? Math.max(av, bv) : Math.min(av, bv)
  return { value, stamp: cloneStamp(maxStamp(aStamp, bStamp)!) }
}

// ---- 归一化快照上的 stamp 访问（normalizeSnapshot 保证存在实体均有对应记录） ----

function entryPresentStamp(s: SyncSnapshot, id: string): Stamp {
  return s.stamps.entries[id]!.present
}

function entryFieldStamp(s: SyncSnapshot, id: string, f: EntryStampField): Stamp {
  const rec = s.stamps.entries[id]!
  return rec.fields[f] ?? rec.present
}

function tagPresentStamp(s: SyncSnapshot, id: string): Stamp {
  return s.stamps.tags[id]!.present
}

function tagNameStamp(s: SyncSnapshot, id: string): Stamp {
  return s.stamps.tags[id]!.name
}

function indexEntries(s: SyncSnapshot): Map<string, OtpEntry> {
  return new Map(s.vault.entries.map((e) => [e.uuid, e]))
}

function indexTags(s: SyncSnapshot): Map<string, Tag> {
  return new Map(s.vault.tags.map((t) => [t.id, t]))
}

function tombKey(kind: TargetKind, id: string): string {
  return `${kind}\u0000${id}`
}

function indexTombstones(s: SyncSnapshot): Map<string, Tombstone> {
  const map = new Map<string, Tombstone>()
  for (const t of s.tombstones) {
    const key = tombKey(t.kind, t.id)
    const prev = map.get(key)
    if (!prev || compareStamp(t.stamp, prev.stamp) > 0) {
      map.set(key, { kind: t.kind, id: t.id, stamp: cloneStamp(t.stamp) })
    }
  }
  return map
}

function tombStampOf(map: Map<string, Tombstone>, kind: TargetKind, id: string): Stamp | null {
  const t = map.get(tombKey(kind, id))
  return t ? t.stamp : null
}

function mergeExtraEntryFieldStamps(
  aFields: Partial<Record<EntryStampField, Stamp>>,
  bFields: Partial<Record<EntryStampField, Stamp>>,
  computed: Partial<Record<EntryStampField, Stamp>>,
): Partial<Record<EntryStampField, Stamp>> {
  const out: Partial<Record<EntryStampField, Stamp>> = {}
  for (const [k, v] of Object.entries(computed)) out[k as EntryStampField] = cloneStamp(v!)
  const keys = new Set<string>([...Object.keys(aFields), ...Object.keys(bFields)])
  for (const k of keys) {
    const field = k as EntryStampField
    if (out[field] !== undefined) continue
    out[field] = maxStamp(aFields[field], bFields[field])!
  }
  return out
}

interface MergedEntry {
  entry: OtpEntry
  stamps: EntryStampRecord
  conflicts: ConflictRecord[]
}

function mergeEntryPresent(
  baseEntry: OtpEntry | undefined,
  aEntry: OtpEntry,
  bEntry: OtpEntry,
  aSnap: SyncSnapshot,
  bSnap: SyncSnapshot,
  id: string,
): MergedEntry {
  const out: Record<string, unknown> = { uuid: id }
  const fields: Partial<Record<EntryStampField, Stamp>> = {}
  const conflicts: ConflictRecord[] = []
  const baseRecord = baseEntry as unknown as Record<string, unknown> | undefined
  const aRecord = aEntry as unknown as Record<string, unknown>
  const bRecord = bEntry as unknown as Record<string, unknown>

  for (const f of ENTRY_SEMANTIC_FIELDS) {
    const baseVal = baseRecord ? baseRecord[f] : undefined
    const aVal = aRecord[f]
    const bVal = bRecord[f]
    const aStamp = entryFieldStamp(aSnap, id, f)
    const bStamp = entryFieldStamp(bSnap, id, f)
    if (f === 'tagIds') {
      out[f] = mergeTagIds(baseVal, aVal, bVal)
      fields[f] = cloneStamp(maxStamp(aStamp, bStamp)!)
      continue
    }
    const res = mergeSemanticValue(baseVal, aVal, bVal, aStamp, bStamp)
    if (res.conflictSides) {
      conflicts.push(makeConflictRecord('entry', id, f, res.conflictBase, res.conflictSides, 1))
    }
    if (res.value !== undefined && res.value !== null) {
      out[f] = cloneClean(res.value)
      fields[f] = cloneStamp(res.stamp)
    }
  }

  const order = pickByStamp(
    finiteOrder(aEntry.order),
    finiteOrder(bEntry.order),
    entryFieldStamp(aSnap, id, 'order'),
    entryFieldStamp(bSnap, id, 'order'),
  )
  out.order = cloneClean(order.value)
  fields.order = cloneStamp(order.stamp)

  const createdAt = mergeNumberExtremum(
    'min',
    aEntry.createdAt,
    bEntry.createdAt,
    entryFieldStamp(aSnap, id, 'createdAt'),
    entryFieldStamp(bSnap, id, 'createdAt'),
  )
  if (createdAt) {
    out.createdAt = cloneClean(createdAt.value)
    fields.createdAt = cloneStamp(createdAt.stamp)
  }

  const updatedAt = mergeNumberExtremum(
    'max',
    aEntry.updatedAt,
    bEntry.updatedAt,
    entryFieldStamp(aSnap, id, 'updatedAt'),
    entryFieldStamp(bSnap, id, 'updatedAt'),
  )
  if (updatedAt) {
    out.updatedAt = cloneClean(updatedAt.value)
    fields.updatedAt = cloneStamp(updatedAt.stamp)
  }

  const mergedFields = mergeExtraEntryFieldStamps(
    aSnap.stamps.entries[id]!.fields,
    bSnap.stamps.entries[id]!.fields,
    fields,
  )
  const present = maxStamp(entryPresentStamp(aSnap, id), entryPresentStamp(bSnap, id))!
  return {
    entry: out as unknown as OtpEntry,
    stamps: { present: cloneStamp(present), fields: mergedFields },
    conflicts,
  }
}

interface MergedTag {
  tag: Tag
  stamps: TagStampRecord
  conflicts: ConflictRecord[]
}

function mergeTagPresent(
  baseTag: Tag | undefined,
  aTag: Tag,
  bTag: Tag,
  aSnap: SyncSnapshot,
  bSnap: SyncSnapshot,
  id: string,
): MergedTag {
  const res = mergeSemanticValue(
    baseTag?.name,
    aTag.name,
    bTag.name,
    tagNameStamp(aSnap, id),
    tagNameStamp(bSnap, id),
  )
  const conflicts: ConflictRecord[] = []
  if (res.conflictSides) {
    conflicts.push(makeConflictRecord('tag', id, 'name', res.conflictBase, res.conflictSides, 1))
  }
  const tag: Record<string, unknown> = { id }
  if (res.value !== undefined && res.value !== null) tag.name = cloneClean(res.value)
  const present = maxStamp(tagPresentStamp(aSnap, id), tagPresentStamp(bSnap, id))!
  return {
    tag: tag as unknown as Tag,
    stamps: { present: cloneStamp(present), name: cloneStamp(res.stamp) },
    conflicts,
  }
}

function mergeEntryStampRecords(
  a: EntryStampRecord | undefined,
  b: EntryStampRecord | undefined,
): EntryStampRecord {
  const present = maxStamp(a?.present, b?.present)!
  const fields: Partial<Record<EntryStampField, Stamp>> = {}
  const keys = new Set<string>([...Object.keys(a?.fields ?? {}), ...Object.keys(b?.fields ?? {})])
  for (const key of keys) {
    const field = key as EntryStampField
    fields[field] = maxStamp(a?.fields?.[field], b?.fields?.[field])!
  }
  return { present: cloneStamp(present), fields }
}

function mergeTagStampRecords(
  a: TagStampRecord | undefined,
  b: TagStampRecord | undefined,
): TagStampRecord {
  return {
    present: cloneStamp(maxStamp(a?.present, b?.present)!),
    name: cloneStamp(maxStamp(a?.name, b?.name)!),
  }
}

interface MergedEntries {
  entries: OtpEntry[]
  stamps: Record<string, EntryStampRecord>
  tombstones: Tombstone[]
  conflicts: ConflictRecord[]
}

interface PresenceResolution<T> {
  action: 'both' | 'keep' | 'delete' | 'none'
  entity?: T
  sideSnap?: SyncSnapshot
  tombstoneStamp?: Stamp
  conflict?: ConflictRecord
}

function collectEntityIds<T>(
  baseMap: Map<string, T>,
  aMap: Map<string, T>,
  bMap: Map<string, T>,
  baseTomb: Map<string, Tombstone>,
  aTomb: Map<string, Tombstone>,
  bTomb: Map<string, Tombstone>,
  kind: TargetKind,
): string[] {
  const ids = new Set<string>([...baseMap.keys(), ...aMap.keys(), ...bMap.keys()])
  for (const map of [baseTomb, aTomb, bTomb]) {
    for (const t of map.values()) if (t.kind === kind) ids.add(t.id)
  }
  return [...ids].sort(compareString)
}

/** 条目/标签共用的存在性与墓碑裁决（纯计算，不修改输入）：返回保留侧裁决、删除墓碑或双方都在。 */
function resolveEntityPresence<T>(
  kind: TargetKind,
  id: string,
  baseSnap: SyncSnapshot | null,
  aSnap: SyncSnapshot,
  bSnap: SyncSnapshot,
  be: T | undefined,
  ae: T | undefined,
  ce: T | undefined,
  at: Stamp | null,
  ct: Stamp | null,
  bt: Stamp | null,
  presentStamp: (s: SyncSnapshot, id: string) => Stamp,
  isModified: (baseEntity: T, sideEntity: T) => boolean,
): PresenceResolution<T> {
  if (be !== undefined) {
    const basePresent = presentStamp(baseSnap!, id)
    if (ae !== undefined && ce !== undefined) return { action: 'both' }
    if (ae !== undefined || ce !== undefined) {
      const side = (ae ?? ce) as T
      const sideSnap = ae !== undefined ? aSnap : bSnap
      const otherTomb = ae !== undefined ? ct : at
      const present = presentStamp(sideSnap, id)
      const delStamp = otherTomb ?? basePresent
      if (isModified(be, side)) {
        // 删/改对撞：保留修改方 + present 冲突，winner 指向修改方（与戳大小无关）
        return {
          action: 'keep',
          entity: side,
          sideSnap,
          conflict: makePresentConflict(kind, id, be, side, present, delStamp, true),
        }
      }
      return { action: 'delete', tombstoneStamp: delStamp }
    }
    const stamp = maxStamp(at, ct)
    return stamp ? { action: 'delete', tombstoneStamp: stamp } : { action: 'none' }
  }
  if (ae !== undefined && ce !== undefined) return { action: 'both' }
  if (ae !== undefined || ce !== undefined) {
    const side = (ae ?? ce) as T
    const sideSnap = ae !== undefined ? aSnap : bSnap
    const otherTomb = ae !== undefined ? ct : at
    const present = presentStamp(sideSnap, id)
    const effectiveTomb = maxStamp(otherTomb, bt)
    if (effectiveTomb === null) {
      // 缺失且无墓碑不推断删除：并集保留
      return { action: 'keep', entity: side, sideSnap }
    }
    const keep = compareStamp(present, effectiveTomb) > 0
    // base=null 或 base 墓碑已变更/缺失时，条目与墓碑对撞记 present 冲突（败者内容不静默丢失）
    const collision =
      otherTomb !== null &&
      (baseSnap === null || bt === null || compareStamp(otherTomb, bt) !== 0)
    const conflict = collision
      ? makePresentConflict(kind, id, undefined, side, present, otherTomb!, keep)
      : undefined
    if (keep) return { action: 'keep', entity: side, sideSnap, conflict }
    return { action: 'delete', tombstoneStamp: effectiveTomb, conflict }
  }
  const stamp = maxStamp(at, ct)
  return stamp ? { action: 'delete', tombstoneStamp: stamp } : { action: 'none' }
}

function mergeEntries(
  baseSnap: SyncSnapshot | null,
  aSnap: SyncSnapshot,
  bSnap: SyncSnapshot,
): MergedEntries {
  const baseEntries = baseSnap ? indexEntries(baseSnap) : new Map<string, OtpEntry>()
  const aEntries = indexEntries(aSnap)
  const bEntries = indexEntries(bSnap)
  const baseTomb = baseSnap ? indexTombstones(baseSnap) : new Map<string, Tombstone>()
  const aTomb = indexTombstones(aSnap)
  const bTomb = indexTombstones(bSnap)

  const entries: OtpEntry[] = []
  const stamps: Record<string, EntryStampRecord> = {}
  const tombstones: Tombstone[] = []
  const conflicts: ConflictRecord[] = []

  for (const id of collectEntityIds(baseEntries, aEntries, bEntries, baseTomb, aTomb, bTomb, 'entry')) {
    const be = baseEntries.get(id)
    const ae = aEntries.get(id)
    const ce = bEntries.get(id)
    const at = tombStampOf(aTomb, 'entry', id)
    const ct = tombStampOf(bTomb, 'entry', id)
    const bt = tombStampOf(baseTomb, 'entry', id)
    const res = resolveEntityPresence<OtpEntry>(
      'entry', id, baseSnap, aSnap, bSnap, be, ae, ce, at, ct, bt,
      entryPresentStamp, entrySemanticModified,
    )
    if (res.action === 'both') {
      const merged = mergeEntryPresent(be, ae!, ce!, aSnap, bSnap, id)
      entries.push(merged.entry)
      stamps[id] = merged.stamps
      conflicts.push(...merged.conflicts)
      continue
    }
    if (res.conflict) conflicts.push(res.conflict)
    if (res.action === 'keep') {
      entries.push(cloneEntryForOutput(res.entity!))
      stamps[id] = cloneClean(res.sideSnap!.stamps.entries[id]!)
    } else if (res.action === 'delete') {
      tombstones.push({ kind: 'entry', id, stamp: cloneStamp(res.tombstoneStamp!) })
    }
  }

  // 不在结果 vault 中的 stamp 记录（已删条目/历史遗留）：按两侧并集确定性保留，保证幂等
  const sideStampIds = new Set([
    ...Object.keys(aSnap.stamps.entries),
    ...Object.keys(bSnap.stamps.entries),
  ])
  for (const id of [...sideStampIds].sort(compareString)) {
    if (stamps[id] !== undefined) continue
    stamps[id] = mergeEntryStampRecords(aSnap.stamps.entries[id], bSnap.stamps.entries[id])
  }

  return { entries, stamps, tombstones, conflicts }
}

interface MergedTags {
  tags: Tag[]
  stamps: Record<string, TagStampRecord>
  tombstones: Tombstone[]
  conflicts: ConflictRecord[]
}

function mergeTags(
  baseSnap: SyncSnapshot | null,
  aSnap: SyncSnapshot,
  bSnap: SyncSnapshot,
): MergedTags {
  const baseTags = baseSnap ? indexTags(baseSnap) : new Map<string, Tag>()
  const aTags = indexTags(aSnap)
  const bTags = indexTags(bSnap)
  const baseTomb = baseSnap ? indexTombstones(baseSnap) : new Map<string, Tombstone>()
  const aTomb = indexTombstones(aSnap)
  const bTomb = indexTombstones(bSnap)

  const tags: Tag[] = []
  const stamps: Record<string, TagStampRecord> = {}
  const tombstones: Tombstone[] = []
  const conflicts: ConflictRecord[] = []

  for (const id of collectEntityIds(baseTags, aTags, bTags, baseTomb, aTomb, bTomb, 'tag')) {
    const be = baseTags.get(id)
    const ae = aTags.get(id)
    const ce = bTags.get(id)
    const at = tombStampOf(aTomb, 'tag', id)
    const ct = tombStampOf(bTomb, 'tag', id)
    const bt = tombStampOf(baseTomb, 'tag', id)
    const res = resolveEntityPresence<Tag>(
      'tag', id, baseSnap, aSnap, bSnap, be, ae, ce, at, ct, bt,
      tagPresentStamp, tagModified,
    )
    if (res.action === 'both') {
      const merged = mergeTagPresent(be, ae!, ce!, aSnap, bSnap, id)
      tags.push(merged.tag)
      stamps[id] = merged.stamps
      conflicts.push(...merged.conflicts)
      continue
    }
    if (res.conflict) conflicts.push(res.conflict)
    if (res.action === 'keep') {
      tags.push(cloneTagForOutput(res.entity!))
      stamps[id] = cloneClean(res.sideSnap!.stamps.tags[id]!)
    } else if (res.action === 'delete') {
      tombstones.push({ kind: 'tag', id, stamp: cloneStamp(res.tombstoneStamp!) })
    }
  }

  const sideStampIds = new Set([
    ...Object.keys(aSnap.stamps.tags),
    ...Object.keys(bSnap.stamps.tags),
  ])
  for (const id of [...sideStampIds].sort(compareString)) {
    if (stamps[id] !== undefined) continue
    stamps[id] = mergeTagStampRecords(aSnap.stamps.tags[id], bSnap.stamps.tags[id])
  }

  return { tags, stamps, tombstones, conflicts }
}

function compareConflictForCap(a: ConflictRecord, b: ConflictRecord): number {
  let cmp: number
  if (a.resolvedStamp && b.resolvedStamp) cmp = compareStamp(a.resolvedStamp, b.resolvedStamp)
  else if (a.resolvedStamp) cmp = 1
  else if (b.resolvedStamp) cmp = -1
  else cmp = 0
  return cmp || compareString(a.id, b.id)
}

function compareConflictOutput(a: ConflictRecord, b: ConflictRecord): number {
  return compareString(a.id, b.id)
}

function mergeConflicts(
  aSnap: SyncSnapshot,
  bSnap: SyncSnapshot,
  generated: ConflictRecord[],
): { conflicts: ConflictRecord[]; created: ConflictRecord[] } {
  const inputRecords = [...aSnap.conflicts, ...bSnap.conflicts]
  const inputIds = new Set(inputRecords.map((c) => c.id))
  const groups = new Map<string, ConflictRecord[]>()
  for (const rec of [...inputRecords, ...generated]) {
    const list = groups.get(rec.id)
    if (list) list.push(rec)
    else groups.set(rec.id, [rec])
  }

  const merged: ConflictRecord[] = []
  for (const recs of groups.values()) {
    const sortedRecs = [...recs].sort((x, y) =>
      compareString(canonicalJson(x), canonicalJson(y)),
    )
    let resolved = false
    let resolvedStamp: Stamp | null = null
    for (const r of recs) {
      if (r.resolved) resolved = true
      resolvedStamp = maxStamp(resolvedStamp, r.resolvedStamp)
    }
    const out = cloneConflictRecord(sortedRecs[0]!)
    out.resolved = resolved
    out.resolvedStamp = resolvedStamp
    merged.push(out)
  }

  const unresolved = merged.filter((c) => !c.resolved)
  const resolvedList = merged.filter((c) => c.resolved)
  resolvedList.sort(compareConflictForCap)
  const keptResolved =
    resolvedList.length > RESOLVED_CONFLICT_CAP
      ? resolvedList.slice(resolvedList.length - RESOLVED_CONFLICT_CAP)
      : resolvedList
  const conflicts = [...unresolved, ...keptResolved].sort(compareConflictOutput)

  const generatedIds = new Set(generated.map((c) => c.id))
  const newlyCreated = new Set([...generatedIds].filter((id) => !inputIds.has(id)))
  const created = conflicts
    .filter((c) => newlyCreated.has(c.id))
    .map((c) => cloneConflictRecord(c))

  return { conflicts, created }
}

/** 将 RevisionDoc 投影为纯快照（剔除修订字段与 vault.rev，深拷贝不共享引用） */
export function docToSnapshot(doc: RevisionDoc): SyncSnapshot {
  return {
    vault: stripVaultRev(doc.vault),
    tombstones: doc.tombstones.map((t) => cloneClean(t)),
    conflicts: doc.conflicts.map((c) => cloneConflictRecord(c)),
    stamps: cloneClean(doc.stamps),
  }
}

/** 规范化输入快照：补齐缺失 stamp；缺失的字段/标签名 stamp 优先沿用该实体 present stamp，
 *  使部分省略字段戳的手工/旧快照也能继承条目级时间，而非落到最小零戳。 */
function normalizeInput(s: SyncSnapshot): SyncSnapshot {
  const norm = normalizeSnapshot(s, ZERO_STAMP)
  for (const e of norm.vault.entries) {
    const raw = s.stamps?.entries?.[e.uuid]
    if (raw?.present) {
      const fields = norm.stamps.entries[e.uuid]!.fields
      for (const f of Object.keys(fields) as EntryStampField[]) {
        if (raw.fields?.[f] === undefined) fields[f] = cloneStamp(raw.present)
      }
    }
  }
  for (const t of norm.vault.tags) {
    const raw = s.stamps?.tags?.[t.id]
    if (raw?.present && raw.name === undefined) {
      norm.stamps.tags[t.id]!.name = cloneStamp(raw.present)
    }
  }
  return norm
}

function compareEntries(a: OtpEntry, b: OtpEntry): number {
  return finiteOrder(a.order) - finiteOrder(b.order) || compareString(a.uuid, b.uuid)
}

function compareTags(a: Tag, b: Tag): number {
  return compareString(a.id, b.id)
}

/**
 * 纯函数字段级三方合并（base=null 降级两方合并）。
 * 不修改任何入参，输出对参数交换对称（canonicalJson 等价）且满足 merge(base,x,x)=x。
 */
export function mergeState(
  base: SyncSnapshot | null,
  a: SyncSnapshot,
  b: SyncSnapshot,
): MergeStateResult {
  const baseSnap = base ? normalizeInput(base) : null
  const aSnap = normalizeInput(a)
  const bSnap = normalizeInput(b)

  const entryResult = mergeEntries(baseSnap, aSnap, bSnap)
  const tagResult = mergeTags(baseSnap, aSnap, bSnap)
  const generated = [...entryResult.conflicts, ...tagResult.conflicts]
  const { conflicts, created } = mergeConflicts(aSnap, bSnap, generated)

  const entries = entryResult.entries.sort(compareEntries)
  const tags = tagResult.tags.sort(compareTags)
  const tombstones = sortTombstones([...entryResult.tombstones, ...tagResult.tombstones])
  const vault: Vault = {
    version: 2,
    entries,
    tags,
    updatedAt: Math.max(aSnap.vault.updatedAt || 0, bSnap.vault.updatedAt || 0),
  }
  const snapshot: SyncSnapshot = {
    vault,
    tombstones,
    conflicts,
    stamps: { entries: entryResult.stamps, tags: tagResult.stamps },
  }
  return { snapshot, createdConflicts: created, degraded: base === null }
}
