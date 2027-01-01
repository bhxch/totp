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
export interface SyncLease {
  acquire(key: string): Promise<SyncLeaseHandle | null>
  /** [可选] 租约后端可用性探测：runner 在 acquire 返回 null 后以 try/catch 调用——false 或抛错 =
   *  租约后端不可用/调用失败，本轮回退旧同步路径；true/缺省 = 租约被其他上下文占用（busy 跳过态）。
   *  实现应区分「占用」与「命令/API 失败」：最近一次 acquire 因后端错误失败时返回 false，
   *  下一次 acquire 开始/成功后恢复 true（不得因一次暂时失败永久判定不可用）。 */
  isAvailable?(): boolean | Promise<boolean>
}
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
  /** pull 两步持久化的待应用修订（不推进 localHead/headDoc/workingMeta）：先保存待应用文档与本地 vault
   *  基线 hash，再应用 vault，成功后晋升为 headDoc/localHead/workingMeta+pendingPublish=true 并清空。
   *  启动时若有待应用文档：当前 vault 等于其内容则直接晋升；等于本地基线 hash 则重放应用后晋升；
   *  两者都不等（期间用户已改本地/做冲突裁决）则丢弃待应用文档、走正常同步重算，绝不覆盖本地。旧状态缺省 null */
  pendingApplyDoc: RevisionDoc | null
  /** 保存待应用文档时的本地 vault 内容 hash（判断应用前是否被用户改动过） */
  pendingApplyBaseHash: string | null
  /** 待应用文档晋升时应写入 legacyImportedHash 的目标值（旧对象导入合并场景） */
  pendingApplyLegacyHash: string | null
  /** GC 已首次观察到不可解码且不可达的修订 id 集合（首次只登记跳过不删；后续 GC 轮仍不可解才删除，
   *  避免把其他设备正在上传的半成品/瞬时损坏对象立刻当垃圾删掉。旧状态缺省为空数组） */
  gcUndecodableSeen: string[]
}
