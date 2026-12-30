// packages/core/src/sync/versioned/types.ts
// 带版本云同步核心类型（spec §6.2 / §7.1）
import type { Vault } from '../../model'

export interface SyncStore {
  list(prefix: string): Promise<string[]>
  get(key: string): Promise<Uint8Array | null>
  put(key: string, data: Uint8Array): Promise<void>
  delete(key: string): Promise<void>
}
export interface SyncLeaseHandle { release(): Promise<void> }
export interface SyncLease { acquire(key: string): Promise<SyncLeaseHandle | null> }
export interface Stamp { logicalTime: number; deviceId: string }
export type TargetKind = 'entry' | 'tag'
export const ENTRY_SEMANTIC_FIELDS = ['type', 'issuer', 'label', 'secret', 'algorithm', 'digits', 'period', 'counter', 'note', 'icon', 'matchRules', 'tagIds', 'pinned', 'pin'] as const
export type EntrySemanticField = (typeof ENTRY_SEMANTIC_FIELDS)[number]
export type EntryStampField = EntrySemanticField | 'order' | 'createdAt' | 'updatedAt'
export interface Tombstone { kind: TargetKind; id: string; stamp: Stamp }
export interface ConflictSide { value: unknown; stamp: Stamp } // null 表示字段/条目/标签不存在
export interface ConflictRecord {
  id: string; kind: TargetKind; targetId: string; field: string
  base: unknown
  sides: [ConflictSide, ConflictSide] // 按 compareStamp 升序，保证参数交换对称
  winner: 0 | 1
  resolved: boolean
  resolvedStamp: Stamp | null
}
export interface StampTable {
  entries: Record<string, { present: Stamp; fields: Partial<Record<EntryStampField, Stamp>> }>
  tags: Record<string, { present: Stamp; name: Stamp }>
}
export interface SyncMetaState { tombstones: Tombstone[]; conflicts: ConflictRecord[]; stamps: StampTable }
export interface SyncSnapshot extends SyncMetaState { vault: Vault }
export interface RevisionDoc extends SyncSnapshot {
  format: 1; id: string; parents: string[]; deviceId: string
  generation: number; logicalTime: number; createdAt: number
}
export interface VersionedSyncState {
  format: 1; localHead: string | null; headDoc: RevisionDoc | null
  workingMeta: SyncMetaState; legacyImportedHash: string | null; pendingPublish: boolean
}
