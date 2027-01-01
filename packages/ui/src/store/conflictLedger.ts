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
  /** 自写抑制窗口（毫秒，createVueStore selfWriteSuppressMs 透传；缺省 500）：v2 账本自身写盘后
   *  窗口内的 versionedConflicts/vault 变更通知视为自身回声跳过重载（防旧盘面覆盖刚裁决/镜像条目） */
  selfWriteSuppressMs?: number
  /** 窗口锁定代数（createVueStore 传 encryption.generation）：递增即发生过 lock()。入队写盘任务捕获
   *  入队时代数，执行时/锁定再解锁后不匹配即丢弃（防把锁定前 ref 写盘）；缺省恒 0（无加密测试替身） */
  lockGeneration?: () => number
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
  /** v2 账本 mutation/save/reload 串行链：并发 add/prune/resolve/reload 按调用顺序执行，写盘每次读最新
   *  ref；reload 排在在途 save 之后且用 epoch 拒绝陈旧快照（不得覆盖请求后的本地 mutation） */
  let versionedChain: Promise<void> = Promise.resolve()
  /** 本地 mutation 代数（add/prune/resolve/drop/回滚均递增）；reload 以请求时 epoch 判定快照是否过期 */
  let versionedEpoch = 0
  /** v2 账本最近一次本地写盘/变更时间（自写回声抑制窗口） */
  let lastSelfWriteVersioned = 0
  const selfWriteSuppressMs = deps.selfWriteSuppressMs ?? 500
  const lockGen = (): number => deps.lockGeneration?.() ?? 0
  /** 任务是否已因锁定/锁定再解锁而过期（过期任务丢弃：不写盘、不回滚、不碰已清空/重载的 ref） */
  const isStaleGen = (gen: number): boolean => deps.isLocked() || lockGen() !== gen

  function entryKey(e: VersionedConflictEntry): string {
    return `${e.sourceId}\u0000${e.record.id}`
  }
  function enqueueVersioned<T>(task: () => Promise<T>): Promise<T> {
    const p = versionedChain.then(task)
    versionedChain = p.then(() => {}, () => {})
    return p
  }
  /** 本地 mutation 记点：递增 epoch（使在途 reload 快照作废）+ 自写抑制时间戳 */
  function bumpVersioned(): void {
    versionedEpoch++
    lastSelfWriteVersioned = Date.now()
  }
  /** 当前 ref 写盘（串行链任务内调用）；锁定态拒绝写盘（避免锁定后的待写任务把清空态落盘） */
  async function writeVersionedNow(): Promise<void> {
    if (deps.isLocked()) throw new Error('库已锁定')
    lastSelfWriteVersioned = Date.now()
    await saveVersionedConflictEntries(adapter, versionedConflicts.value, sealFor())
  }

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
    await reloadVersionedInternal(true)
  }

  /** v2 镜像重载内部实现（串行排在在途写盘之后）：
   *  - 自写抑制：非强制且处于自写窗口内的通知视为自身回声直接跳过（保护刚裁决/镜像的内存态）；
   *  - 陈旧快照拒绝：请求后发生任何本地 mutation（epoch 变化）则丢弃本次盘面读取结果，不覆盖新状态；
   *  - 锁定态清空不持明文；core load 自身保证不抛（adapter 故障/解密失败/损坏均回落 []）。 */
  function reloadVersionedInternal(bypassSuppression: boolean): Promise<void> {
    if (!bypassSuppression && Date.now() - lastSelfWriteVersioned < selfWriteSuppressMs) return Promise.resolve()
    const requestEpoch = versionedEpoch
    const requestGen = lockGen()
    return enqueueVersioned(async () => {
      if (deps.isLocked()) {
        versionedConflicts.value = []
        return
      }
      const loaded = await loadVersionedConflictEntries(adapter, sealFor())
      if (deps.isLocked()) {
        versionedConflicts.value = []
        return
      }
      // 请求后已有本地变更（epoch）或锁定代数前进（lock→unlock）→ 拒绝陈旧盘面覆盖
      if (versionedEpoch !== requestEpoch || lockGen() !== requestGen) return
      versionedConflicts.value = loaded
    })
  }

  /** 仅重载 v2 冲突镜像（多上下文同步通知：versionedMergeConflicts 键或 vault 变更时调用） */
  function reloadVersioned(): Promise<void> {
    return reloadVersionedInternal(false)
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
   *  ref 同步更新（首个 await 前）——runner 轮末 onConflicts 读取 versionedConflictCount 时账本
   *  已是本轮最新值（宿主账本即计数源）；写盘经串行链读最新 ref。落盘失败保留内存最新镜像
   *  （真实同步结果不回滚），下次写盘/解锁重载自愈。 */
  function addVersioned(sourceId: string, records: ConflictRecord[]): Promise<void> {
    // 锁定检查先于任何 ref 修改（锁定清空不变量：不得把含秘密记录写回内存/回写锁定前 ref）
    if (deps.isLocked()) return Promise.reject(new Error('库已锁定'))
    const gen = lockGen()
    const others = versionedConflicts.value.filter((e) => e.sourceId !== sourceId)
    const incoming: VersionedConflictEntry[] = records.map((record) => ({ sourceId, record }))
    bumpVersioned()
    versionedConflicts.value = normalizeVersionedConflictEntries([...others, ...incoming])
    return enqueueVersioned(async () => {
      if (isStaleGen(gen)) return // 入队后锁定（含锁定再解锁）：陈旧写盘任务丢弃
      await writeVersionedNow()
    })
  }

  /** v2 冲突镜像回收（Important 1）：仅保留当前活跃 v2 primary 源（activeSourceId=null 清空全部）；
   *  源移除/禁用/改 replica/改 keep/切换 primary/长期回退 legacy 后清掉旧源幽灵条目，避免计数残留。
   *  无变化跳过；落盘失败在当前 ref 上做逆操作（恢复本次移除条目，保留等待写盘期间的并发 add/reload，
   *  不恢复旧引用覆盖新状态）后上抛。 */
  function pruneVersioned(activeSourceId: string | null): Promise<void> {
    if (deps.isLocked()) return Promise.reject(new Error('库已锁定'))
    const gen = lockGen()
    const prev = versionedConflicts.value
    const kept = activeSourceId === null ? [] : prev.filter((e) => e.sourceId === activeSourceId)
    if (kept.length === prev.length) return Promise.resolve()
    const removed = prev.filter((e) => !(activeSourceId === null ? false : e.sourceId === activeSourceId))
    bumpVersioned()
    versionedConflicts.value = kept
    return enqueueVersioned(async () => {
      if (isStaleGen(gen)) return // 入队后锁定：陈旧写盘任务丢弃
      try {
        await writeVersionedNow()
      } catch (err) {
        if (isStaleGen(gen)) return // 写盘期间锁定：不回滚（ref 已被锁定清空），静默丢弃
        const present = new Set(versionedConflicts.value.map(entryKey))
        const restore = removed.filter((e) => !present.has(entryKey(e)))
        bumpVersioned()
        versionedConflicts.value = normalizeVersionedConflictEntries([...versionedConflicts.value, ...restore])
        throw err
      }
    })
  }

  /** v2 冲突镜像落盘（seal 语义同 legacy conflictStore；调用方须自行处理失败回滚） */
  function saveVersioned(): Promise<void> {
    if (deps.isLocked()) return Promise.reject(new Error('库已锁定'))
    const gen = lockGen()
    return enqueueVersioned(async () => {
      if (isStaleGen(gen)) return
      await writeVersionedNow()
    })
  }

  /** 注册 v2 冲突解决器（宿主 runner 工厂装配时调用；传 null 注销） */
  function setVersionedResolver(fn: VersionedConflictResolver | null): void {
    versionedResolver = fn
  }

  /** 移除镜像条目并落盘+对账（sourceId+id 精确定位，Minor 1）；落盘失败仅告警（幽灵清理最佳努力） */
  async function dropVersionedEntry(sourceId: string, conflictId: string): Promise<void> {
    if (deps.isLocked()) return
    const gen = lockGen()
    const idx = versionedConflicts.value.findIndex(
      (e) => e.sourceId === sourceId && e.record.id === conflictId,
    )
    if (idx === -1) {
      deps.onConflictCountChanged?.(totalCount.value) // 早退路径计数回调一致
      return
    }
    bumpVersioned()
    versionedConflicts.value = normalizeVersionedConflictEntries(
      versionedConflicts.value.filter((_, i) => i !== idx),
    )
    try {
      await enqueueVersioned(async () => {
        if (isStaleGen(gen)) return
        await writeVersionedNow()
      })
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
   *  - 落盘失败 → 在当前 ref 上做逆操作（若该条目仍缺则补回；保留等待写盘期间并发 add/reload
   *    的新增）并上抛；真实 state 已解决时下次同步镜像或再次裁决（幽灵清理）自愈。 */
  async function resolveVersioned(conflictId: string, pick: 0 | 1, sourceId?: string): Promise<void> {
    if (deps.isLocked()) throw new Error('库已锁定') // 锁定检查先于查/改 ref
    const entry = versionedConflicts.value.find(
      (e) => e.record.id === conflictId && (sourceId === undefined || e.sourceId === sourceId),
    )
    if (!entry || entry.record.resolved) throw new Error('版本化冲突不存在')
    if (versionedResolver === null) throw new Error('版本化冲突解决器未注册')
    try {
      await versionedResolver(conflictId, pick, entry.sourceId)
    } catch (err) {
      if (err instanceof Error && err.message === '版本化冲突不存在' && !deps.isLocked()) {
        await dropVersionedEntry(entry.sourceId, conflictId)
      }
      throw err
    }
    if (deps.isLocked()) throw new Error('库已锁定') // resolver 等待期间锁定：不把秘密/旧 ref 写回
    // resolver 等待期间账本可能已被并发 add/reload 更新：在 current ref 上重新定位目标条目
    const currentEntry = versionedConflicts.value.find(
      (e) => e.sourceId === entry.sourceId && e.record.id === conflictId,
    )
    if (currentEntry === undefined) {
      deps.onConflictCountChanged?.(totalCount.value) // 早退路径计数回调一致
      return
    }
    const gen = lockGen()
    bumpVersioned()
    versionedConflicts.value = normalizeVersionedConflictEntries(
      versionedConflicts.value.filter(
        (e) => !(e.sourceId === entry.sourceId && e.record.id === conflictId),
      ),
    )
    return enqueueVersioned(async () => {
      if (isStaleGen(gen)) return // 入队后锁定：陈旧写盘任务丢弃
      try {
        await writeVersionedNow()
      } catch (err) {
        if (isStaleGen(gen)) return // 写盘期间锁定：不回滚（ref 已清空），静默丢弃
        const present = new Set(versionedConflicts.value.map(entryKey))
        if (!present.has(entryKey(currentEntry))) {
          bumpVersioned()
          versionedConflicts.value = normalizeVersionedConflictEntries([
            ...versionedConflicts.value,
            currentEntry,
          ])
        }
        throw err
      }
      deps.onConflictCountChanged?.(totalCount.value)
    })
  }

  /** 锁定清空（记录含整条目秘密；盘上密文留待解锁重装载）；epoch 递增使在途 reload 快照作废 */
  function clear(): void {
    versionedEpoch++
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
