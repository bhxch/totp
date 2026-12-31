import {
  MERGE_CONFLICTS_MAX, loadMergeConflicts, saveMergeConflicts,
  loadVersionedConflictEntries, normalizeVersionedConflictEntries, saveVersionedConflictEntries,
  type ConflictRecord, type EntryConflict, type Seal, type StorageAdapter, type Vault,
  type VersionedConflictEntry,
} from '@totp/core'
import { computed, ref } from 'vue'

export interface ConflictLedgerDeps {
  adapter: StorageAdapter
  /** 本窗口锁定态（getter，延迟解析——装配序：ledger 先建、加密会话后建）：锁定态不装载不持明文 */
  isLocked(): boolean
  /** 加密会话的 DEK seal 通道（sealWithDek/unsealWithDek 两态语义：未启用加密 null 回落、锁定抛 'vault locked'） */
  sealWithDek(plain: string): Promise<string | null>
  unsealWithDek(sealed: string): Promise<string | null>
  /** 裁决写走主提交队列（自动推进 vault.rev 并触发常规同步） */
  commit(fn: (v: Vault) => Vault): Promise<void>
  /** 裁决成功后的未裁决计数回调（extension 桥到持久计数键 + action badge 即时对账；不传零行为）。
   *  计数为「legacy 条目冲突 + v2 字段冲突」合计未裁决数，与 runner onConflicts 口径一致 */
  onConflictCountChanged?: (count: number) => void
}

/** v2 冲突实际解决器（宿主 runner 工厂注入）：在源租约内以 core resolveConflict 持久化
 *  state.workingMeta 与 vault；sourceId 取自账本镜像条目（多源隔离）。
 *  解决失败（冲突已不存在/源不再 active）应抛错，账本条目保持不变。 */
export type VersionedConflictResolver = (
  conflictId: string,
  pick: 0 | 1,
  sourceId: string,
) => Promise<void> | void

/** 合并冲突记录账本子工厂（R6③ 拆分；spec §3/§4）：runner 同步产出经宿主 addMergeConflictsOp 入库，
 *  裁决走 resolveMergeConflictOp。记录含整条目秘密，随 DEK seal 落盘、锁定清空、解锁重装载
 *  （与保管区同生命周期）；baseSnapshot（SourceSyncState）同保护级由宿主把加密会话的
 *  sealWithDek/unsealWithDek 接进 core loadSyncState/saveSyncState 的 Seal 参数。
 *  Task 15 新增 v2 字段级冲突镜像：versionedConflicts（VersionedConflictEntry[]，带 sourceId）
 *  经 addVersioned 按源整体替换（open 记录镜像；源在结果中消失/全部裁决即清空该源条目），
 *  resolveVersioned 通过宿主注入的 VersionedConflictResolver 落地真实 state/vault 变更后
 *  从镜像移除条目并落盘。两套计数相互独立（conflictCount=legacy，versionedCount=v2 open），
 *  合计 totalCount 供 badge/横幅口径。 */
export function createConflictLedger(deps: ConflictLedgerDeps) {
  const { adapter, commit } = deps
  /** 条目级合并冲突记录（spec §3/§4）：宿主 runner onMergeConflicts 桥入库 */
  const conflicts = ref<EntryConflict[]>([])
  /** 未裁决合并冲突计数（legacy 条目冲突） */
  const count = computed(() => conflicts.value.length)
  /** v2 字段级冲突镜像（宿主 runner onVersionedConflicts 桥入库；按 sourceId 隔离） */
  const versionedConflicts = ref<VersionedConflictEntry[]>([])
  /** 未裁决 v2 字段级冲突计数（open = !record.resolved） */
  const versionedCount = computed(() => versionedConflicts.value.filter((e) => !e.record.resolved).length)
  /** 合计未裁决数（badge/横幅与 onConflictCountChanged 口径：legacy + v2） */
  const totalCount = computed(() => count.value + versionedCount.value)
  /** 宿主注入的 v2 冲突解决器（null=宿主未装配 v2/已注销） */
  let versionedResolver: VersionedConflictResolver | null = null
  /** v2 账本写盘串行链（并发 add/prune/resolve 的写盘按调用顺序执行，每次读最新 ref） */
  let versionedSaveChain: Promise<void> = Promise.resolve()

  /** 冲突记录通道的 Seal 装配（load/save 共用）：未启用加密 null 回落原文/明文；锁定抛
   *  'vault locked'（load 侧由 core 捕获回落空列表，save 侧整体失败交调用方按下轮重做处理） */
  function sealFor(): Seal {
    return {
      seal: async (plain) => (await deps.sealWithDek(plain)) ?? plain,
      unseal: async (sealed) => (await deps.unsealWithDek(sealed)) ?? sealed,
    }
  }

  /** 从盘装载合并冲突记录（解锁路径汇合点调用）：锁定态不装载不持明文（记录含整条目秘密）；
   *  损坏/换 DEK 回落空列表（core 内部兜底） */
  async function reload(): Promise<void> {
    if (deps.isLocked()) {
      conflicts.value = []
      versionedConflicts.value = []
      return
    }
    try {
      conflicts.value = await loadMergeConflicts(adapter, sealFor())
    } catch {
      conflicts.value = []
    }
    await reloadVersioned()
  }

  /** 仅重载 v2 冲突镜像（多上下文同步通知：versionedMergeConflicts 键或 vault 变更时调用）；
   *  锁定态清空不持明文；core load 自身保证不抛（adapter 故障/解密失败/损坏均回落 []） */
  async function reloadVersioned(): Promise<void> {
    if (deps.isLocked()) {
      versionedConflicts.value = []
      return
    }
    versionedConflicts.value = await loadVersionedConflictEntries(adapter, sealFor())
  }

  /** 追加合并冲突（宿主 runner onMergeConflicts 桥）：同 entryId 以新记录替换（最新胜），
   *  超上限裁最旧（与 core saveMergeConflicts 的上限语义一致，内存视图同步裁剪） */
  async function add(incoming: EntryConflict[]): Promise<void> {
    if (incoming.length === 0) return
    const map = new Map(conflicts.value.map((c) => [c.entryId, c]))
    for (const c of incoming) map.set(c.entryId, c)
    const list = [...map.values()]
    conflicts.value = list.length > MERGE_CONFLICTS_MAX ? list.slice(list.length - MERGE_CONFLICTS_MAX) : list
    await save()
  }

  /** 冲突记录落盘（conflicts 变更时调用；seal 语义同 syncState） */
  async function save(): Promise<void> {
    await saveMergeConflicts(adapter, conflicts.value, sealFor())
  }

  /** 冲突裁决（spec §3/§4，T11 冲突列表消费）：pick='theirs' 以 conflict.theirs 替换条目，
   *  pick='ours' 取 conflict.ours。pick 侧为 null 即确认该侧删除 → chosen=null 删除条目（两侧
   *  语义对称：本地方已删除点「取本地方」=确认删除，与云地方已删除点「取云地方」同——旧实现
   *  的 ?? base 回退会让 base 旧版本复活，与本地方已删除标注矛盾，已移除）。写经 commit（自动
   *  推进 vault.rev 并触发常规同步），随后从列表移除并落盘。无对应记录抛错（列表 UI 不会出现
   *  该入口，防御兜底） */
  async function resolve(entryId: string, pick: 'ours' | 'theirs'): Promise<void> {
    const conflict = conflicts.value.find((c) => c.entryId === entryId)
    if (!conflict) throw new Error('合并冲突记录不存在')
    // 不变量（vaultMerge 产出侧保证）：ours 与 theirs 永不同时为 null——删/改对撞记录恰一方 null
    // （另一侧为保留的修改方，base 必非 null）；双改对撞两侧均非 null。故 pick 侧 null 即确认删除，
    // base 仅作记录不做回退源
    const chosen = pick === 'theirs' ? conflict.theirs : conflict.ours
    await commit((v) => {
      const rest = v.entries.filter((e) => e.uuid !== entryId)
      return { ...v, entries: chosen ? [...rest, chosen] : rest }
    })
    conflicts.value = conflicts.value.filter((c) => c.entryId !== entryId)
    await save()
    deps.onConflictCountChanged?.(totalCount.value)
  }

  /** v2 冲突镜像写入（宿主 runner onVersionedConflicts 桥）：按 sourceId 整体替换该源条目
   *  （incoming=最近一轮 v2 结果的 open 冲突；空数组=该源已无未裁决冲突，清空旧镜像）。
   *  ref 在首个 await 之前同步更新——runner 轮末 onConflicts 读取 versionedConflictCount
   *  时账本已是本轮最新值（宿主账本即计数源）。落盘失败仅告警（下轮重报） */
  async function addVersioned(sourceId: string, records: ConflictRecord[]): Promise<void> {
    const others = versionedConflicts.value.filter((e) => e.sourceId !== sourceId)
    const incoming: VersionedConflictEntry[] = records.map((record) => ({ sourceId, record }))
    versionedConflicts.value = normalizeVersionedConflictEntries([...others, ...incoming])
    await saveVersioned()
  }

  /** v2 冲突镜像回收（Important 1）：仅保留当前活跃 v2 primary 源（activeSourceId=null 清空全部）；
   *  源移除/禁用/改 replica/改 keep/切换 primary/长期回退 legacy 后清掉旧源幽灵条目，避免计数残留。
   *  无变化时跳过落盘；落盘失败回滚内存（与盘一致，下轮重试）。 */
  async function pruneVersioned(activeSourceId: string | null): Promise<void> {
    const prev = versionedConflicts.value
    const kept = activeSourceId === null ? [] : prev.filter((e) => e.sourceId === activeSourceId)
    if (kept.length === prev.length) return
    versionedConflicts.value = kept
    try {
      await saveVersioned()
    } catch (err) {
      if (!deps.isLocked()) versionedConflicts.value = prev
      throw err
    }
  }

  /** v2 冲突镜像落盘（seal 语义同 legacy conflictStore）：串行链保证并发 add/prune/resolve 的
   *  多次写盘按调用顺序执行且每次写最新 ref 快照（避免乱序完成把旧列表写回盘上） */
  function saveVersioned(): Promise<void> {
    const task = versionedSaveChain.then(async () => {
      await saveVersionedConflictEntries(adapter, versionedConflicts.value, sealFor())
    })
    versionedSaveChain = task.catch(() => {})
    return task
  }

  /** 注册 v2 冲突解决器（宿主 runner 工厂装配时调用；传 null 注销） */
  function setVersionedResolver(fn: VersionedConflictResolver | null): void {
    versionedResolver = fn
  }

  /** 移除镜像条目并落盘+对账（sourceId+id 精确定位，Minor 1）；落盘失败仅告警（幽灵清理最佳努力） */
  async function dropVersionedEntry(sourceId: string, conflictId: string): Promise<void> {
    versionedConflicts.value = versionedConflicts.value.filter(
      (e) => !(e.sourceId === sourceId && e.record.id === conflictId),
    )
    try {
      await saveVersioned()
    } catch (err) {
      console.warn('[conflictLedger] 版本化冲突账本落盘失败', err)
    }
    deps.onConflictCountChanged?.(totalCount.value)
  }

  /** 裁决 v2 字段级冲突：按 (sourceId?, conflictId) 定位镜像条目（不存在/已裁决 → 抛
   *  「版本化冲突不存在」），交宿主解决器在租约内持久化 state+vault；成功后移除镜像条目、落盘并
   *  即时对账计数。失败语义：
   *  - 解决器报「版本化冲突不存在」（源已移除/切换/已裁决的幽灵条目）→ 丢弃镜像条目并仍上抛；
   *  - 解决器其它错误 → 镜像保持不变可重试；
   *  - 落盘失败 → 回滚内存镜像到旧值（与盘一致）并上抛；真实 state 已解决时下次同步镜像或
   *    再次裁决（幽灵清理）自愈。 */
  async function resolveVersioned(conflictId: string, pick: 0 | 1, sourceId?: string): Promise<void> {
    const entry = versionedConflicts.value.find(
      (e) => e.record.id === conflictId && (sourceId === undefined || e.sourceId === sourceId),
    )
    if (!entry || entry.record.resolved) throw new Error('版本化冲突不存在')
    if (versionedResolver === null) throw new Error('版本化冲突解决器未注册')
    try {
      await versionedResolver(conflictId, pick, entry.sourceId)
    } catch (err) {
      if (err instanceof Error && err.message === '版本化冲突不存在') {
        await dropVersionedEntry(entry.sourceId, conflictId)
      }
      throw err
    }
    const prev = versionedConflicts.value
    versionedConflicts.value = prev.filter(
      (e) => !(e.sourceId === entry.sourceId && e.record.id === conflictId),
    )
    try {
      await saveVersioned()
    } catch (err) {
      if (!deps.isLocked()) versionedConflicts.value = prev
      throw err
    }
    deps.onConflictCountChanged?.(totalCount.value)
  }

  /** 锁定清空（记录含整条目秘密；盘上密文留待解锁重装载） */
  function clear(): void {
    conflicts.value = []
    versionedConflicts.value = []
  }

  return {
    conflicts, count, versionedConflicts, versionedCount, totalCount,
    reload, reloadVersioned, add, save, resolve, addVersioned, pruneVersioned, saveVersioned, resolveVersioned,
    setVersionedResolver, clear,
  }
}

export type ConflictLedger = ReturnType<typeof createConflictLedger>
