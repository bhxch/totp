// packages/core/src/sync/versioned/localCommit.ts
// Task 3：本地修订构建、脏判定纯函数（spec §6.2 / §7.1 / B-01..B-08 / J-01 / J-02）
import type { OtpEntry, Tag, Vault } from '../../model'
import { canonicalJson } from '../../cloud/canonical'
import {
  ENTRY_SEMANTIC_FIELDS,
  type ConflictRecord,
  type EntryStampField,
  type RevisionDoc,
  type Stamp,
  type StampTable,
  type SyncMetaState,
  type Tombstone,
} from './types'
import {
  canonicalMeta,
  capResolvedConflicts,
  emptyMeta,
  maxStamp,
  normalizeSnapshot,
  sortTombstones,
  stripVaultRev,
} from './stamps'
import { docToSnapshot } from './mergeState'

type EntryStampRecord = StampTable['entries'][string]
type TagStampRecord = StampTable['tags'][string]

const ENTRY_STAMP_FIELDS: readonly EntryStampField[] = [
  ...ENTRY_SEMANTIC_FIELDS,
  'order',
  'createdAt',
  'updatedAt',
]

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

function cloneEntryStampRecord(rec: EntryStampRecord): EntryStampRecord {
  const fields: Partial<Record<EntryStampField, Stamp>> = {}
  for (const [k, v] of Object.entries(rec.fields)) {
    fields[k as EntryStampField] = cloneStamp(v!)
  }
  return { present: cloneStamp(rec.present), fields }
}

function cloneTagStampRecord(rec: TagStampRecord): TagStampRecord {
  return { present: cloneStamp(rec.present), name: cloneStamp(rec.name) }
}

function normVal(value: unknown): unknown {
  return value === undefined ? null : value
}

function equalFieldValue(a: unknown, b: unknown): boolean {
  return canonicalJson(normVal(a)) === canonicalJson(normVal(b))
}

function finiteOrder(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function compareEntries(a: OtpEntry, b: OtpEntry): number {
  return finiteOrder(a.order) - finiteOrder(b.order) || compareString(a.uuid, b.uuid)
}

function compareTags(a: Tag, b: Tag): number {
  return compareString(a.id, b.id)
}

function compareConflicts(a: ConflictRecord, b: ConflictRecord): number {
  return compareString(a.id, b.id) || compareString(canonicalJson(a), canonicalJson(b))
}

function presentEntryFields(entry: OtpEntry): EntryStampField[] {
  return ENTRY_STAMP_FIELDS.filter((f) => (entry as unknown as Record<string, unknown>)[f] !== undefined)
}

function entryStampFromEntry(entry: OtpEntry, stamp: Stamp): EntryStampRecord {
  const fields: Partial<Record<EntryStampField, Stamp>> = {}
  for (const f of presentEntryFields(entry)) fields[f] = cloneStamp(stamp)
  return { present: cloneStamp(stamp), fields }
}

function tombKey(kind: Tombstone['kind'], id: string): string {
  return `${kind}\u0000${id}`
}

function indexEntries(entries: readonly OtpEntry[]): Map<string, OtpEntry> {
  return new Map(entries.map((e) => [e.uuid, e]))
}

function indexTags(tags: readonly Tag[]): Map<string, Tag> {
  return new Map(tags.map((t) => [t.id, t]))
}

interface TombstoneBuildResult {
  tombstones: Tombstone[]
  recreatedEntries: Set<string>
  recreatedTags: Set<string>
}

function buildTombstones(
  headDoc: RevisionDoc | null,
  workingMeta: SyncMetaState,
  workingEntries: Map<string, OtpEntry>,
  workingTags: Map<string, Tag>,
  commitStamp: Stamp,
): TombstoneBuildResult {
  const baseline = new Map<string, Tombstone>()
  const addTombstones = (list: readonly Tombstone[] | undefined): void => {
    for (const t of list ?? []) {
      const key = tombKey(t.kind, t.id)
      const prev = baseline.get(key)
      baseline.set(key, {
        kind: t.kind,
        id: t.id,
        stamp: maxStamp(prev?.stamp, t.stamp)!,
      })
    }
  }
  addTombstones(workingMeta.tombstones)
  if (headDoc) addTombstones(headDoc.tombstones)

  const recreatedEntries = new Set<string>()
  const recreatedTags = new Set<string>()
  for (const id of workingEntries.keys()) {
    if (baseline.delete(tombKey('entry', id))) recreatedEntries.add(id)
  }
  for (const id of workingTags.keys()) {
    if (baseline.delete(tombKey('tag', id))) recreatedTags.add(id)
  }

  if (headDoc) {
    for (const id of indexEntries(headDoc.vault.entries).keys()) {
      if (workingEntries.has(id)) continue
      const key = tombKey('entry', id)
      const prev = baseline.get(key)
      baseline.set(key, {
        kind: 'entry',
        id,
        stamp: maxStamp(prev?.stamp, commitStamp)!,
      })
    }
    for (const id of indexTags(headDoc.vault.tags).keys()) {
      if (workingTags.has(id)) continue
      const key = tombKey('tag', id)
      const prev = baseline.get(key)
      baseline.set(key, {
        kind: 'tag',
        id,
        stamp: maxStamp(prev?.stamp, commitStamp)!,
      })
    }
  }

  return {
    tombstones: sortTombstones([...baseline.values()]),
    recreatedEntries,
    recreatedTags,
  }
}

function cloneEntryFields(
  fields: Partial<Record<EntryStampField, Stamp>>,
): Partial<Record<EntryStampField, Stamp>> {
  const out: Partial<Record<EntryStampField, Stamp>> = {}
  for (const [k, v] of Object.entries(fields)) {
    out[k as EntryStampField] = cloneStamp(v!)
  }
  return out
}

function sortEntryStampTable(table: StampTable['entries']): StampTable['entries'] {
  const out: StampTable['entries'] = {}
  for (const id of Object.keys(table).sort(compareString)) {
    const rec = table[id]!
    const fields: Partial<Record<EntryStampField, Stamp>> = {}
    for (const f of Object.keys(rec.fields).sort(compareString)) {
      fields[f as EntryStampField] = cloneStamp(rec.fields[f as EntryStampField]!)
    }
    out[id] = { present: cloneStamp(rec.present), fields }
  }
  return out
}

function sortTagStampTable(table: StampTable['tags']): StampTable['tags'] {
  const out: StampTable['tags'] = {}
  for (const id of Object.keys(table).sort(compareString)) {
    out[id] = cloneTagStampRecord(table[id]!)
  }
  return out
}

function workingStampTables(meta: SyncMetaState): StampTable {
  const stamps = meta.stamps ?? ({} as Partial<StampTable>)
  return {
    entries: stamps.entries ?? {},
    tags: stamps.tags ?? {},
  }
}

function collectConflicts(headDoc: RevisionDoc | null, workingMeta: SyncMetaState): ConflictRecord[] {
  const working = (workingMeta.conflicts ?? []).map(cloneConflict)
  const workingIds = new Set(working.map((c) => c.id))
  const inherited = headDoc
    ? (headDoc.conflicts ?? [])
        .map(cloneConflict)
        .filter((c) => !workingIds.has(c.id))
    : []
  // 与 mergeState 同一裁剪口径：未解决全保留，已解决按 (resolvedStamp, id) 保留最新 100 条
  return capResolvedConflicts([...working, ...inherited]).sort(compareConflicts)
}

/** RevisionDoc 的元数据投影（深拷贝，不共享引用；不再包含 vault 与修订字段） */
export function docMeta(doc: RevisionDoc): SyncMetaState {
  const snap = docToSnapshot(doc)
  return {
    tombstones: snap.tombstones,
    conflicts: snap.conflicts,
    stamps: snap.stamps,
  }
}

/**
 * 脏判定：headDoc 为空时仅「空 vault（无条目/标签）且空元数据」为干净；
 * 否则 vault 规范化内容（剔除 rev）或元数据规范化内容任一不同即脏。
 */
export function isDirty(
  headDoc: RevisionDoc | null,
  workingMeta: SyncMetaState,
  vault: Vault,
): boolean {
  const strippedVault = stripVaultRev(vault)
  if (headDoc === null) {
    if (
      strippedVault.entries.length === 0 &&
      strippedVault.tags.length === 0 &&
      canonicalMeta(workingMeta) === canonicalMeta(emptyMeta())
    ) {
      return false
    }
    return true
  }
  if (canonicalJson(strippedVault) !== canonicalJson(stripVaultRev(headDoc.vault))) {
    return true
  }
  return canonicalMeta(workingMeta) !== canonicalMeta(docMeta(headDoc))
}

/**
 * 以 headDoc 为父（或无父根修订）构建本地修订文档：
 * - 新/重建实体全部存在字段与 present 盖提交戳，变化字段盖提交戳，未变字段沿用父戳；
 * - 相对父消失的实体新增提交戳墓碑，重现实体移除墓碑；
 * - vault 剔除 rev、保留 updatedAt，输出条目/标签/墓碑/冲突/stamps 确定性排序；
 * - workingMeta 的冲突（含 resolved 变化）与必要既有墓碑保留。
 */
export function buildLocalDoc(opts: {
  id: string
  createdAt: number
  deviceId: string
  headDoc: RevisionDoc | null
  workingMeta: SyncMetaState
  vault: Vault
}): RevisionDoc {
  const { id, createdAt, deviceId, headDoc, workingMeta, vault } = opts
  const logicalTime = headDoc ? headDoc.logicalTime + 1 : 1
  const generation = headDoc ? headDoc.generation + 1 : 1
  const commitStamp: Stamp = { logicalTime, deviceId }

  const stripped = stripVaultRev(vault)
  const workingEntries = indexEntries(stripped.entries)
  const workingTags = indexTags(stripped.tags)
  const sortedVault: Vault = {
    ...stripped,
    entries: [...stripped.entries].sort(compareEntries),
    tags: [...stripped.tags].sort(compareTags),
  }

  const { tombstones, recreatedEntries, recreatedTags } = buildTombstones(
    headDoc,
    workingMeta,
    workingEntries,
    workingTags,
    commitStamp,
  )

  const entryStamps: StampTable['entries'] = {}
  const tagStamps: StampTable['tags'] = {}

  if (headDoc) {
    const headFallback: Stamp = { logicalTime: headDoc.logicalTime, deviceId: headDoc.deviceId }
    const headNorm = normalizeSnapshot(
      {
        vault: headDoc.vault,
        tombstones: headDoc.tombstones ?? [],
        conflicts: headDoc.conflicts ?? [],
        stamps: headDoc.stamps ?? { entries: {}, tags: {} },
      },
      headFallback,
    )
    for (const [eid, rec] of Object.entries(headNorm.stamps.entries)) {
      entryStamps[eid] = cloneEntryStampRecord(rec)
    }
    for (const [tid, rec] of Object.entries(headNorm.stamps.tags)) {
      tagStamps[tid] = cloneTagStampRecord(rec)
    }
    const workingStamps = workingStampTables(workingMeta)
    const headEntries = indexEntries(headNorm.vault.entries)
    const headTags = indexTags(headNorm.vault.tags)

    for (const e of sortedVault.entries) {
      const eid = e.uuid
      const headEntry = headEntries.get(eid)
      if (headEntry === undefined || recreatedEntries.has(eid)) {
        entryStamps[eid] = entryStampFromEntry(e, commitStamp)
        continue
      }
      const baseRec = entryStamps[eid]!
      const workingRec = workingStamps.entries[eid]
      const fields = cloneEntryFields(baseRec.fields)
      for (const f of ENTRY_STAMP_FIELDS) {
        const current = (e as unknown as Record<string, unknown>)[f]
        const previous = (headEntry as unknown as Record<string, unknown>)[f]
        if (!equalFieldValue(current, previous)) {
          fields[f] = cloneStamp(commitStamp)
          continue
        }
        const workingStamp = workingRec?.fields?.[f]
        if (workingStamp !== undefined) fields[f] = maxStamp(fields[f], workingStamp)!
      }
      entryStamps[eid] = {
        present: maxStamp(baseRec.present, workingRec?.present)!,
        fields,
      }
    }

    for (const t of sortedVault.tags) {
      const tid = t.id
      const headTag = headTags.get(tid)
      if (headTag === undefined || recreatedTags.has(tid)) {
        tagStamps[tid] = { present: cloneStamp(commitStamp), name: cloneStamp(commitStamp) }
        continue
      }
      const baseRec = tagStamps[tid]!
      const workingRec = workingStamps.tags[tid]
      tagStamps[tid] = {
        present: maxStamp(baseRec.present, workingRec?.present)!,
        name: equalFieldValue(t.name, headTag.name)
          ? maxStamp(baseRec.name, workingRec?.name)!
          : cloneStamp(commitStamp),
      }
    }
  } else {
    const normalized = normalizeSnapshot(
      {
        vault: stripped,
        tombstones: workingMeta.tombstones ?? [],
        conflicts: workingMeta.conflicts ?? [],
        stamps: workingMeta.stamps ?? { entries: {}, tags: {} },
      },
      commitStamp,
    )
    for (const [eid, rec] of Object.entries(normalized.stamps.entries)) {
      entryStamps[eid] = cloneEntryStampRecord(rec)
    }
    for (const [tid, rec] of Object.entries(normalized.stamps.tags)) {
      tagStamps[tid] = cloneTagStampRecord(rec)
    }
    for (const e of sortedVault.entries) {
      if (recreatedEntries.has(e.uuid)) {
        entryStamps[e.uuid] = entryStampFromEntry(e, commitStamp)
      }
    }
    for (const t of sortedVault.tags) {
      if (recreatedTags.has(t.id)) {
        tagStamps[t.id] = { present: cloneStamp(commitStamp), name: cloneStamp(commitStamp) }
      }
    }
  }

  return {
    format: 1,
    id,
    parents: headDoc ? [headDoc.id] : [],
    deviceId,
    generation,
    logicalTime,
    createdAt,
    vault: sortedVault,
    tombstones,
    conflicts: collectConflicts(headDoc, workingMeta),
    stamps: {
      entries: sortEntryStampTable(entryStamps),
      tags: sortTagStampTable(tagStamps),
    },
  }
}
