import {
  canonicalJson, createGDriveSyncStore, createOneDriveSyncStore, createSyncStore,
  isVersionedPrimaryCandidate, loadDeviceId, loadSources, loadSourcesStrict, loadSyncState, loadVersionedSyncState,
  resolveConflict, saveSyncState, saveVersionedSyncState,
  type BackupSource, type CloudCred, type ConflictRecord, type StorageAdapter, type SyncLease,
  type SyncLeaseHandle, type SyncMetaState, type SyncStore, type Vault,
} from '@totp/core'
// ui 基建(runner 编排/OAuth backend/确认与进度桥)经包名自引用导入(Node/TS 支持包名自引用):
// 两端宿主测试对 '@totp/ui' 的 vi.mock 是唯一拦截点(cloudPlatforms.test/cloudRunnerFactory.test
// 以桩捕获 runner deps 并直调接线成员;相对路径导入不命中 vi.mock,已实测);生产为无害 ESM
// 循环(index 纯 re-export,此处仅函数体内解引 live binding)。
import { createCloudBackend, createCloudSyncRunner, requestMergeConfirm, setSyncProgress } from '@totp/ui'
import type { CloudSyncRunner } from '@totp/ui'
import type { VueStore } from '../store'
import { requireRef, toGetter, type HostRef } from './internal'
import { createRevSeal } from './revSeal'

/**
 * overrides 差异点清单(R4 纪律:仅已核实差异进 overrides):
 * 同型成员(内置,17)= isLocked/getSecret/getVaultJson(实时读 store,未就绪中性兜底:锁定/
 * 无 secret/'null' 快照)/loadSources(装配「启用云源×保管区凭据」对:滤 local、无凭据跳过——
 * 锁定态 credsCache 为空自然全跳过;显示名缓存每轮刷新,审查 I4)/loadSyncState/saveSyncState
 * (rev 基线 + DEK seal,与手动通道共用 createRevSeal)/deviceId/makeBackend(五后端 switch)/
 * persistAdopted(replaceAllOp)/kdfProfile/sourceName/onMergeConflicts(fire-and-forget)/
 * conflictCount/onManualConfirm/onProgress/onError/onAuthFailure(条件注册)/run 包装。
 * 版本化同步新增接线(Task 14 + 评审修复):makeSyncStore 缺省直造 GDrive/OneDrive 适配器并转发 OAuth
 *  onCredChange 轮转回调(sourceId 由 runner 传入,缺省按 credsCache 凭证对象反查 → saveSourceCredOp 回存
 *  首推 fileId/轮转 token),其余 provider 走 core createSyncStore);makeBackend 同透传 onCredChange
 *  (旧单对象/legacy reader/旧 replica 路径 GDrive/OneDrive 轮转与 fileId、Gist public 回写);
 *  loadVersionedState/saveVersionedState(core stateStore
 *  + 与旧 rev 基线同款 createRevSeal,分键 cloudSyncStateV2 旧键保留)、onVersionedConflicts(按 primary
 *  sourceId 整体替换镜像入 store 冲突账本 addVersionedConflictsOp,另透传可选宿主回调)、
 *  versionedConflictCount(读账本 versionedConflictCount 作为 v2 计数源,与 legacy conflictCount 相加
 *  不双计)、setVersionedConflictResolver(注册真实解决器:租约内加载 v2 状态+vault → core resolveConflict
 *  → replaceAllOp + saveVersionedSyncState;下一轮同步提交 resolved 修订)。makeSyncLease 为可选 overrides
 *  注入(扩展 Web Locks /
 *  桌面 Tauri),缺省不传 → runner v2 不 eligible 回退旧同步路径。createCloudSyncRunnerForStore 返回
 *  { run, runVersionedManual, isVersionedPrimarySource, ensureVersionedConflictResolver }(后两项供 CloudCard
 *  版本化手动入口与重置判定;ensureVersionedConflictResolver 供 desktop store 就绪点懒绑定冲突解决器)。
 * 注入差异(6 必选 + 1 可选 + 1 标志,全部已核实):
 * - t(非差异、必选注入):runner 状态摘要/retention 提示记录时取词,两端签名同型但绑定各自 i18n;
 * - contentHash(存储通道):desktop=localStorage cloudContentHash;extension=storage.local 同名键;
 * - saveConflictBackup(已核实差异「目录冲突副本」):desktop=AppData 目录文件(返回名随 outcome
 *   透传);extension=storage.local 列表滚动删;
 * - retentionNote(文案键):extension=cloudAuto.retention*(deleted=0 不提示);desktop=
 *   desktop.retention*(deleted=0 照记);
 * - recordStatus(分隔符+写盘通道):desktop=localStorage cloudAutoStatus(desktop.noteSep);
 *   extension=storage.local 同名键(cloudAuto.noteSep);notes 收集/清空顺序语义由工厂内置;
 * - onConflicts(已核准差异「badge/横幅通道」):extension=storage.local cloudConflictCount 跨
 *   上下文通道 + action badge「!」;console 留痕由工厂内置(两端逐字);
 * - authFailureThrows(extension 独有「authError 包装」):true 时 onAuthFailure 暂存消息/状态码,
 *   run resolve 后转 reject(status 挂错误对象,审查 I2 结构化判定)——syncScheduler 凭据失效
 *   分类(停轮询)依赖 reject 感知;desktop 无跟随调度器,不传=不注册收集器、run 无包装
 *   (core 对目标级失败本就不抛错,可观测行为与原装配一致)。
 * overrides 键数 8 ≪ deps 同型成员 17 → 该工厂可抽。
 */

export interface CloudRunnerOverrides {
  /** 状态摘要/清理提示翻译器(D2 抽串:记录时取词,随 locale 联动;摘要持久化后不回填) */
  t(key: string, params?: Record<string, unknown>): string
  /** auto 内容门持久基线(spec §1.3):上次成功同步的规范化内容 hash,null=删键(下轮全量重试) */
  contentHash: { load(): Promise<string | null>; save(h: string | null): Promise<void> }
  /** 冲突副本落盘(key=源 id)。审查 I9:Promise 原样交回 core await——写盘拒绝 → 该目标同步失败 */
  saveConflictBackup(key: string, bytes: Uint8Array): Promise<string | null | void>
  /** keep 源远端滚动删除提示(deleted>0=清理 N 份 / 0=无信息量可不提示 / <0=后端不支持哨兵);
   *  返回 null 不并入状态摘要。F6:runKeepRetention 的 onDeleted 已扩 truncated 位(名单来自
   *  截断分页),runner 转发层只取前两位——截断告警由手动通道状态行呈现,本 overrides 形态不变 */
  retentionNote(name: string, deleted: number): string | null
  /** 「上次自动同步」状态记录(ok 三态:true/false/null=跳过;design §4.1 {at, ok, summary})。
   *  notes=本轮 retention 提示(工厂保证先逐源 onRetentionDeleted 后 recordStatus、消费即清空
   *  不跨轮残留),拼接分隔符与写盘通道由宿主定 */
  recordStatus(ok: boolean | null, summary: string, notes: readonly string[]): void
  /** 冲突强提示宿主通道(spec §4;console 留痕内置):0=全部裁决或无冲突。缺省仅 console */
  onConflicts?(count: number): void
  /** 凭据失效转 run reject(extension 独有,T4):见文件头 overrides 清单 */
  authFailureThrows?: boolean
  /** [可选·版本化同步] 凭据 → 版本化 SyncStore（缺省直造 GDrive/OneDrive 转发 onCredChange + 其余 core
   *  createSyncStore；sourceId 供 OAuth 回存定位源；测试可注入 fake） */
  makeSyncStore?(cred: CloudCred, sourceId?: string): SyncStore
  /** [可选·版本化同步] 按源跨上下文租约工厂（扩展=createWebLocksSyncLease；桌面=createTauriSyncLease）。
   *  缺省不传或宿主锁 API 不可用返回 null → runner v2 不 eligible 回退旧路径；租约 acquire 失败时由
   *  SyncLease.isAvailable()（正式可选接口）区分「后端不可用→本轮回退旧路径」与「被占用→busy 跳过态」 */
  makeSyncLease?(sourceId: string): SyncLease | null
  /** [可选·版本化同步] primary v2 未裁决冲突记录回调（Task 15:默认镜像入 store 冲突账本；
   *  本回调为宿主额外观测通道，缺省 no-op） */
  onVersionedConflicts?(records: ConflictRecord[], sourceId?: string): void
}

/**
 * store 直驱云同步 runner 装配(R4 自两端收敛;返回 CloudSyncRunner = run + 版本化手动入口/重置判定,
 * ui createCloudSyncRunner 同一编排,D6 共享实现)。锁定态零网络:runner 内部 isLocked/无 secret
 * 直接 return,调用侧调度器 gate 双保险。
 */
function jsonCloneValue<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T
}

function sameFieldValue(a: unknown, b: unknown): boolean {
  const norm = (v: unknown): unknown => (v === undefined ? null : v)
  return canonicalJson(norm(a)) === canonicalJson(norm(b))
}

/**
 * 裁决 state 落盘失败后的 vault 定向补偿（Issue 2）：不整库覆盖（会抹掉并发 commit），只在
 * current vault 上把本次裁决改动的目标条目/字段恢复为 before 值，且仅当该目标自裁决后未再被改动
 * （条目/字段仍等于 after 值）；其间其它条目的并发 commit 完整保留；vault.updatedAt 仅在仍为裁决
 * 时间戳 now 时恢复。
 */
function compensateResolvedVault(
  current: Vault,
  before: Vault,
  after: Vault,
  conflict: ConflictRecord,
  now: number,
): Vault {
  const next = jsonCloneValue(current)
  const field = conflict.field
  if (conflict.kind === 'entry') {
    const prevEntry = before.entries.find((e) => e.uuid === conflict.targetId)
    const afterEntry = after.entries.find((e) => e.uuid === conflict.targetId)
    const idx = next.entries.findIndex((e) => e.uuid === conflict.targetId)
    if (field === 'present') {
      if (afterEntry === undefined) {
        // 裁决删除了条目（或条目本就不存在）：当前仍不存在才恢复 prev 条目
        if (idx === -1 && prevEntry !== undefined) next.entries.push(jsonCloneValue(prevEntry))
      } else if (idx !== -1 && canonicalJson(next.entries[idx]) === canonicalJson(afterEntry)) {
        // 整条目替换类裁决：条目自裁决后未被改动才恢复 prev（或移除原本不存在的恢复项）
        if (prevEntry !== undefined) next.entries[idx] = jsonCloneValue(prevEntry)
        else next.entries.splice(idx, 1)
      }
    } else if (idx !== -1 && afterEntry !== undefined) {
      const cur = next.entries[idx] as unknown as Record<string, unknown>
      const afterRec = afterEntry as unknown as Record<string, unknown>
      const prevRec = prevEntry as unknown as Record<string, unknown> | undefined
      // 字段级定向补偿：仅目标字段仍为裁决后值时才回滚该字段（其它字段/条目的并发改动保留）
      if (sameFieldValue(cur[field], afterRec[field])) {
        const prevVal = prevRec?.[field]
        if (prevVal === undefined) delete cur[field]
        else cur[field] = jsonCloneValue(prevVal)
        if (cur.updatedAt === now) {
          if (prevRec?.updatedAt === undefined) delete cur.updatedAt
          else cur.updatedAt = prevRec.updatedAt
        }
      }
    }
  } else {
    const prevTag = before.tags.find((t) => t.id === conflict.targetId)
    const afterTag = after.tags.find((t) => t.id === conflict.targetId)
    const idx = next.tags.findIndex((t) => t.id === conflict.targetId)
    if (field === 'present') {
      if (afterTag === undefined) {
        if (idx === -1 && prevTag !== undefined) next.tags.push(jsonCloneValue(prevTag))
      } else if (idx !== -1 && canonicalJson(next.tags[idx]) === canonicalJson(afterTag)) {
        if (prevTag !== undefined) next.tags[idx] = jsonCloneValue(prevTag)
        else next.tags.splice(idx, 1)
      }
    } else if (idx !== -1 && afterTag !== undefined) {
      const cur = next.tags[idx] as unknown as Record<string, unknown>
      const afterRec = afterTag as unknown as Record<string, unknown>
      const prevRec = prevTag as unknown as Record<string, unknown> | undefined
      if (sameFieldValue(cur[field], afterRec[field])) {
        const prevVal = prevRec?.[field]
        if (prevVal === undefined) delete cur[field]
        else cur[field] = jsonCloneValue(prevVal)
      }
    }
  }
  if (next.updatedAt === now) next.updatedAt = before.updatedAt
  return next
}

export interface StoreCloudSyncRunner extends CloudSyncRunner {
  /** v2 冲突解决器懒绑定（Critical 1）：desktop store 在 onMounted 才就绪（setup 期 getStore()=null），
   *  宿主在 store 就绪点调用；run/runVersionedManual/onVersionedConflicts 入口也会自动确保注册。 */
  ensureVersionedConflictResolver(): void
}

export function createCloudSyncRunnerForStore(
  store: HostRef<VueStore>,
  adapter: HostRef<StorageAdapter>,
  overrides: CloudRunnerOverrides,
): StoreCloudSyncRunner {
  const o = overrides
  const storeOf = toGetter(store)
  const adapterOf = toGetter(adapter)
  const requireStore = (): VueStore => requireRef(storeOf)
  const requireAdapter = (): StorageAdapter => requireRef(adapterOf)

  /** keep 源远端滚动删除的待并入提示(runner 顺序保证:先逐源 onRetentionDeleted 后 recordStatus,
   *  状态写盘前拼入 summary 并清空,不跨轮残留) */
  let retentionNotes: string[] = []

  /** 源 id→名称进程内缓存(审查 I4:runner sourceName 同步解析显示名用);runner 每轮 loadSources
   *  装配时刷新(summary/onRetentionDeleted 均在其后,缓存必已就绪);取不到回退 id */
  const cloudSourceNames = new Map<string, string>()

  /** 本轮凭据失效消息与状态码(T4):runner 经 onAuthFailure 上抛,包装 run 在 resolve 后转 reject
   *  (仅 authFailureThrows 注册收集器——desktop 无调度器依赖 reject,可观测行为不变) */
  let authError: string | null = null
  let authStatus: number | undefined

  /** 凭据对象 → sourceId（versioned makeSyncStore 的 OAuth onCredChange 回存需要按源落保管区）：
   *  先按 credsCache 引用身份，未命中（宿主传凭据副本）再按内容唯一匹配；无命中返回 undefined（不回存） */
  const sourceIdForCred = (cred: CloudCred): string | undefined => {
    const cache = storeOf()?.credsCache.value as Record<string, CloudCred> | undefined
    if (!cache) return undefined
    for (const [id, c] of Object.entries(cache)) if (c === cred) return id
    const json = JSON.stringify(cred)
    const hits = Object.entries(cache).filter(([, c]) => JSON.stringify(c) === json).map(([id]) => id)
    return hits.length === 1 ? hits[0] : undefined
  }
  const persistRotatedCred = (sourceId: string | undefined, next: CloudCred): void => {
    if (sourceId === undefined) return
    try {
      void requireStore().saveSourceCredOp(sourceId, next).catch((err) => {
        console.warn('[cloudAutoSync] 同步适配器凭据回存失败', err)
      })
    } catch (err) {
      console.warn('[cloudAutoSync] 同步适配器凭据回存失败', err)
    }
  }
  /** 版本化 SyncStore 默认工厂：GDrive/OneDrive 直造适配器并转发 OAuth onCredChange（首推建文件 fileId /
   *  refresh_token 轮转回存保管区）；其余 provider 走 core createSyncStore 单一分发 */
  const defaultMakeSyncStore = (cred: CloudCred, sourceId?: string): SyncStore => {
    const ownerId = sourceId ?? sourceIdForCred(cred)
    if (cred.backend === 'gdrive') {
      return createGDriveSyncStore(cred, { onCredChange: (next) => persistRotatedCred(ownerId, next) })
    }
    if (cred.backend === 'onedrive') {
      return createOneDriveSyncStore(cred, { onCredChange: (next) => persistRotatedCred(ownerId, next) })
    }
    return createSyncStore(cred)
  }
  const makeSyncStore = o.makeSyncStore ?? defaultMakeSyncStore
  /** 已绑定解决器的 store 实例（Critical 1：desktop setup 期 store=null，onMounted 后才就绪）——
   *  ensureVersionedConflictResolver 在入口/就绪点惰性注册；同 store 幂等，store 重建后重新绑定 */
  let resolverBoundStore: VueStore | null = null
  function ensureVersionedConflictResolver(): void {
    const s = storeOf()
    if (s === null || s === resolverBoundStore) return
    if (typeof s.setVersionedConflictResolver !== 'function') return
    s.setVersionedConflictResolver((conflictId, pick, sourceId) =>
      resolveVersionedConflict(conflictId, pick, sourceId))
    resolverBoundStore = s
  }
  /** 租约可用性（与 runner leaseIsAvailable 同口径）：缺省/异常/false = 不可用（本轮回退 legacy） */
  async function leaseIsAvailable(lease: SyncLease): Promise<boolean> {
    if (typeof lease.isAvailable !== 'function') return true
    try {
      return Boolean(await lease.isAvailable())
    } catch {
      return false
    }
  }
  /** 租约可用性三态（区分明确不可用与瞬时 IPC/异常，供镜像回收与冲突解决器判定）：
   *  available=可用/被占用（仍活跃）；unavailable=明确返回 false（回退 legacy，可判失活）；
   *  unknown=isAvailable 抛错等瞬时故障（不确定，不得当作失活清理/丢冲突条目）。 */
  type LeaseAvailability = 'available' | 'unavailable' | 'unknown'
  async function leaseAvailability(lease: SyncLease): Promise<LeaseAvailability> {
    if (typeof lease.isAvailable !== 'function') return 'available'
    try {
      return (await lease.isAvailable()) ? 'available' : 'unavailable'
    } catch {
      return 'unknown'
    }
  }
  /** 租约活跃性三态探测：active=健康或 busy（另一上下文正在同步，primary 仍活跃）；inactive=明确回退
   *  legacy（isAvailable=false）；unknown=acquire 抛错/isAvailable 抛错等瞬时 IPC 错误（不确定）。 */
  async function probeLeaseActivity(lease: SyncLease, sourceId: string): Promise<'active' | 'inactive' | 'unknown'> {
    let handle: SyncLeaseHandle | null
    try {
      handle = await lease.acquire(sourceId)
    } catch {
      return 'unknown'
    }
    if (handle === null) {
      const avail = await leaseAvailability(lease)
      if (avail === 'available') return 'active' // 被其他上下文占用：仍视为活跃，保留冲突条目
      return avail === 'unavailable' ? 'inactive' : 'unknown'
    }
    const avail = await leaseAvailability(lease)
    try {
      await handle.release()
    } catch { /* 释放失败不改变探测结论 */ }
    if (avail === 'available') return 'active'
    return avail === 'unavailable' ? 'inactive' : 'unknown'
  }
  type PrimaryActivity =
    | { kind: 'active'; sourceId: string }
    | { kind: 'inactive' }
    | { kind: 'unknown' }
  /** 单个源是否当前活跃 v2 primary（源启用+primary+v2 候选+有凭据+租约可用且非瞬时故障）。
   *  候选不满足（禁用/非 primary/非 v2 候选）= 明确失活；凭据暂缺/租约 IPC 抛错 = 不确定（不清理镜像）。 */
  async function activeV2PrimaryIdOf(source: BackupSource, hasCred: boolean): Promise<PrimaryActivity> {
    if (!source.enabled || source.role !== 'primary' || !isVersionedPrimaryCandidate(source, source.kind)) {
      return { kind: 'inactive' }
    }
    if (!hasCred) return { kind: 'unknown' } // 锁定/刷新瞬间凭据缓存为空：不确定，不清理镜像
    if (o.makeSyncLease === undefined) return { kind: 'inactive' }
    let lease: SyncLease | null
    try {
      lease = o.makeSyncLease(source.id)
    } catch {
      return { kind: 'unknown' }
    }
    if (lease === null) return { kind: 'inactive' }
    const activity = await probeLeaseActivity(lease, source.id)
    if (activity === 'active') return { kind: 'active', sourceId: source.id }
    return { kind: activity === 'inactive' ? 'inactive' : 'unknown' }
  }
  /** 当前 v2 primary 活跃性；pairs 传入时与 runner 本轮的源/草稿 pairs 一致（runVersionedManual
   *  未保存的 primary 切换不被持久化旧源误清，观察项），缺省读持久化 sources×凭据。
   *  读源/存储 IPC 异常返回 unknown（不得当作失活清空全部镜像）。 */
  async function activeVersionedPrimaryId(
    pairs?: Array<{ source: BackupSource; cred?: CloudCred }>,
  ): Promise<PrimaryActivity> {
    if (o.makeSyncLease === undefined) return { kind: 'inactive' }
    try {
      if (pairs !== undefined) {
        const primary = pairs.find((p) => p.source.enabled && p.source.role === 'primary')
        if (primary === undefined) return { kind: 'inactive' }
        return await activeV2PrimaryIdOf(primary.source, primary.cred !== undefined)
      }
      const s = requireStore()
      // 严格读取：存储/IPC 读取异常上抛并由外层 catch 归为 unknown（跳过 prune），不误当无源清空镜像
      const all = await loadSourcesStrict(requireAdapter())
      const primary = all.find((x) => x.enabled && x.role === 'primary')
      if (primary === undefined) return { kind: 'inactive' }
      return await activeV2PrimaryIdOf(primary, s.credsCache.value[primary.id] !== undefined)
    } catch {
      return { kind: 'unknown' }
    }
  }
  /** 按当前活跃 v2 primary 回收账本中其它源（或全部）的幽灵条目；无 prune op 的旧 store 替身跳过。
   *  仅明确结论才回收：active→保留该源清其它；inactive→清空全部；unknown（瞬时 IPC/凭据暂缺）→跳过保留。 */
  async function pruneStaleVersionedConflicts(
    pairs?: Array<{ source: BackupSource; cred?: CloudCred }>,
  ): Promise<void> {
    const s = storeOf()
    if (s === null || s.locked.value || typeof s.pruneVersionedConflictsOp !== 'function') return
    if ((s.versionedConflicts?.value.length ?? 0) === 0) return // 账本为空无需探测租约
    const active = await activeVersionedPrimaryId(pairs)
    let pruneTarget: string | null
    if (pairs !== undefined) {
      // 草稿 pairs 无可用/不确定 v2 primary：本轮 manual 不产生 v2 镜像，跳过 prune 而非清空持久化账本（Low 2）
      if (active.kind !== 'active') return
      pruneTarget = active.sourceId
    } else {
      if (active.kind === 'unknown') return // 瞬时错误/凭据空窗：保留镜像，下轮再探
      pruneTarget = active.kind === 'active' ? active.sourceId : null
    }
    try {
      await s.pruneVersionedConflictsOp(pruneTarget)
    } catch (err) {
      console.warn('[cloudAutoSync] 版本化冲突账本回收失败', err)
    }
  }
  /** 解决器操作串行链（同 host 内并发裁决按序执行，state 读改写不互相覆盖；跨上下文由租约互斥） */
  let resolveChain: Promise<void> = Promise.resolve()
  function resolveVersionedConflict(conflictId: string, pick: 0 | 1, sourceId: string): Promise<void> {
    const task = resolveChain.then(() => doResolveVersionedConflict(conflictId, pick, sourceId))
    resolveChain = task.catch(() => {})
    return task
  }
  /** v2 字段级冲突解决（Task 15）：在 primary 源租约内加载 v2 状态 + 当前 vault，core resolveConflict
   *  计算新 vault/meta；vault 在 store 提交队列内基于「实时 vault」计算并持久化（Important 3：与
   *  legacy commit 队列串行，避免旧快照覆盖并发改动），state.workingMeta 经 core
   *  saveVersionedSyncState 密封落盘（保留 localHead/headDoc/pendingPublish）。
   *  两段持久化失败回滚：state 写失败 → vault 回滚到裁决前快照并上抛（账本条目保留可重试）。
   *  新戳取 headDoc.logicalTime+1 与本机 deviceId；不在此触发同步——本地 dirty 由下一轮同步提交为
   *  含 resolved 记录的新修订（含「仅确认胜者值不变」的解决：vault/meta 仍相对 head 变化 → 脏）。
   *  源不再 active（缺失/禁用/非 primary/非 v2 候选/无凭据/无租约）或冲突已不在 open 集合 →
   *  抛「版本化冲突不存在」；锁定抛「库已锁定」；租约被占用 → 抛可重试错误。 */
  async function doResolveVersionedConflict(conflictId: string, pick: 0 | 1, sourceId: string): Promise<void> {
    const s = requireStore()
    if (s.locked.value) throw new Error('库已锁定')
    if (o.makeSyncLease === undefined) throw new Error('版本化冲突不存在')
    const adapter = requireAdapter()
    // 严格读取：存储/IPC 读取异常上抛（可重试），不误按源不存在丢弃冲突条目
    const all = await loadSourcesStrict(adapter)
    const source = all.find((x) => x.id === sourceId)
    // 源已移除/禁用/非 primary/非 v2 候选 = 明确的「版本化冲突不存在」（账本据此丢弃幽灵条目）
    if (
      source === undefined || !source.enabled || source.role !== 'primary' ||
      !isVersionedPrimaryCandidate(source, source.kind)
    ) {
      throw new Error('版本化冲突不存在')
    }
    // 凭据缓存暂空（锁定/刷新窗口）为不确定瞬时态：报可重试错误，不得按不存在丢弃账本条目
    if (s.credsCache.value[sourceId] === undefined) {
      throw new Error('云源凭据暂不可用，请稍后重试')
    }
    let lease: SyncLease | null
    try {
      lease = o.makeSyncLease(sourceId)
    } catch {
      throw new Error('同步租约暂时不可用，请稍后重试')
    }
    if (lease === null) throw new Error('版本化冲突不存在')
    let handle: SyncLeaseHandle | null
    try {
      handle = await lease.acquire(sourceId)
    } catch {
      // 租约后端瞬时 IPC 错误：可重试，不得当作源失活而丢弃冲突条目
      throw new Error('同步租约暂时不可用，请稍后重试')
    }
    if (handle === null) {
      const avail = await leaseAvailability(lease)
      if (avail === 'unavailable') throw new Error('版本化冲突不存在') // 明确回退 legacy：按源失活处理
      if (avail === 'unknown') throw new Error('同步租约暂时不可用，请稍后重试')
      throw new Error('另一上下文正在同步，请稍后重试')
    }
    try {
      const avail = await leaseAvailability(lease)
      if (avail === 'unavailable') throw new Error('版本化冲突不存在')
      if (avail === 'unknown') throw new Error('同步租约暂时不可用，请稍后重试')
      const state = await loadVersionedSyncState(adapter, sourceId, createRevSeal(s))
      const conflict = state.workingMeta.conflicts.find((c) => c.id === conflictId)
      if (conflict === undefined || conflict.resolved) throw new Error('版本化冲突不存在')
      const deviceId = await loadDeviceId(adapter)
      const stamp = { logicalTime: (state.headDoc?.logicalTime ?? 0) + 1, deviceId }
      const now = Date.now()
      const box: { meta: SyncMetaState | null; before: Vault | null; after: Vault | null } = {
        meta: null,
        before: null,
        after: null,
      }
      // 在 store 提交队列内基于实时 vault 计算 resolveConflict（队列串行于 legacy/v2 其它 commit，
      // 并发裁决不会用旧快照覆盖对方改动）
      await s.commit((liveVault) => {
        box.before = jsonCloneValue(liveVault)
        const resolved = resolveConflict(liveVault, state.workingMeta, conflictId, pick, stamp, now)
        box.meta = resolved.meta
        box.after = jsonCloneValue(resolved.vault)
        return resolved.vault
      })
      if (box.meta === null) throw new Error('版本化冲突不存在')
      try {
        await saveVersionedSyncState(adapter, sourceId, { ...state, workingMeta: box.meta }, createRevSeal(s))
      } catch (err) {
        // 第二段（state）落盘失败：在提交队列内对 current vault 做定向补偿（仅把本次裁决改动的
        // 目标条目/字段恢复为裁决前值，且该目标自裁决后未再变化），保留其间其它并发 commit；
        // 补偿失败（如锁定）仅告警，保持原错误上抛（解锁后 reload 自愈）
        try {
          if (box.before !== null && box.after !== null) {
            await s.commit((currentVault) =>
              compensateResolvedVault(currentVault, box.before!, box.after!, conflict, now))
          }
        } catch (rollbackErr) {
          console.warn('[cloudAutoSync] 版本化冲突裁决定向补偿失败', rollbackErr)
        }
        throw err
      }
    } finally {
      try {
        await handle.release()
      } catch { /* 释放失败不掩盖裁决结果/原始异常 */ }
    }
  }
  const runner = createCloudSyncRunner({
    isLocked: () => storeOf()?.locked.value ?? true,
    getSecret: () => storeOf()?.backupSecret.value ?? null,
    getVaultJson: () => JSON.stringify(storeOf()?.vault ?? null),
    loadSources: async () => {
      const s = requireStore()
      const all = await loadSources(requireAdapter())
      for (const x of all) cloudSourceNames.set(x.id, x.name)
      return all
        .filter((x) => x.kind !== 'local') // 云通道只装配云源(本地源归 BackupCard 通道)
        .map((x) => ({ source: x, cred: s.credsCache.value[x.id] }))
        .filter((p): p is { source: BackupSource; cred: CloudCred } => p.cred !== undefined)
    },
    // rev 基线(spec §1.2)+ DEK seal 静态保护(baseSnapshot 明文落盘问题的修复)
    loadSyncState: (id) => loadSyncState(requireAdapter(), id, createRevSeal(requireStore())),
    saveSyncState: (id, st) => saveSyncState(requireAdapter(), id, st, createRevSeal(requireStore())),
    loadContentHash: () => o.contentHash.load(),
    saveContentHash: (h) => o.contentHash.save(h),
    deviceId: () => loadDeviceId(requireAdapter()),
    // 旧单对象后端（v2 legacy reader / 旧 replica / legacy 全路径）：GDrive/OneDrive OAuth 轮转与首推建 fileId、
    // Gist public 探测经 onCredChange 回存保管区（sourceId 由 runner 传入，缺省按 credsCache 反查）
    makeBackend: (cred, sourceId) => {
      if (cred.backend === 'gdrive' || cred.backend === 'onedrive' || cred.backend === 'gist') {
        return createCloudBackend(cred, (next) => persistRotatedCred(sourceId ?? sourceIdForCred(cred), next))
      }
      return createCloudBackend(cred)
    },
    persistAdopted: (json) => requireStore().replaceAllOp(JSON.parse(json) as Vault),
    saveConflictBackup: (key, bytes) => o.saveConflictBackup(key, bytes),
    // KDF 档位(备份设置所选):云上传/冲突副本 envelope 生成口径与本地备份一致;未就绪兜底 balanced
    kdfProfile: () => storeOf()?.settings.backupKdfProfile ?? 'balanced',
    sourceName: (id) => cloudSourceNames.get(id) ?? id,
    t: o.t,
    // F6:runKeepRetention 的 onDeleted 扩了 truncated 第三参,runner 转发层只透传 (name, deleted)
    // 两位——截断告警由手动通道状态行呈现,notes 通道形态不变
    onRetentionDeleted: (name, deleted) => {
      const note = o.retentionNote(name, deleted)
      if (note) retentionNotes.push(note)
    },
    recordStatus: (ok, summary) => {
      const notes = retentionNotes
      retentionNotes = []
      o.recordStatus(ok, summary, notes)
    },
    // 条目冲突入库桥(spec §3/§4):fire-and-forget,入库失败不影响同步结果(下轮合并重报)
    onMergeConflicts: (conflicts) => {
      void requireStore().addMergeConflictsOp(conflicts).catch((err) => console.warn('[cloudAutoSync] 冲突记录入库失败', err))
    },
    // 版本化同步装配(Task 14):v2 状态密封与旧 rev 基线同款 createRevSeal(分键 cloudSyncStateV2,
    // 旧 SourceSyncState 键保留);makeSyncStore 缺省直造 GDrive/OneDrive 转发 OAuth onCredChange 回存
    // (其余 provider core createSyncStore,见文件头);makeSyncLease 由宿主 overrides 注入,缺省不传 →
    // v2 不 eligible 回退旧路径
    makeSyncStore,
    loadVersionedState: (id) => loadVersionedSyncState(requireAdapter(), id, createRevSeal(requireStore())),
    saveVersionedState: (id, state) => saveVersionedSyncState(requireAdapter(), id, state, createRevSeal(requireStore())),
    ...(o.makeSyncLease ? { makeSyncLease: (id: string) => o.makeSyncLease!(id) } : {}),
    // 版本化冲突账本镜像（Task 15）：按 primary 源整体替换 open 记录（空数组=该源已无未裁决冲突），
    // 并回收其它源幽灵条目（Important 1）；fire-and-forget，入库失败不影响同步结果（下轮重报）。
    // 入口同时懒确保解决器已注册（Critical 1）；另透传可选宿主观测回调
    onVersionedConflicts: (records, sourceId) => {
      ensureVersionedConflictResolver()
      const s = storeOf()
      if (sourceId !== undefined && s !== null && typeof s.addVersionedConflictsOp === 'function') {
        if (typeof s.pruneVersionedConflictsOp === 'function') {
          void s.pruneVersionedConflictsOp(sourceId).catch((err) => console.warn('[cloudAutoSync] 版本化冲突账本回收失败', err))
        }
        void s.addVersionedConflictsOp(sourceId, records).catch((err) => console.warn('[cloudAutoSync] 版本化冲突记录入库失败', err))
      }
      o.onVersionedConflicts?.(records, sourceId)
    },
    // 未裁决冲突计数（legacy + v2 分源口径）：conflictCount=宿主持久 legacy；versionedConflictCount=
    // 宿主冲突账本 v2 open 计数（镜像后账本即计数源，runner 不再叠加内存计数，杜绝双计）
    conflictCount: () => storeOf()?.conflictCount.value ?? 0,
    versionedConflictCount: () => storeOf()?.versionedConflictCount?.value ?? 0,
    // 冲突强提示(spec §4):console 留痕两端逐字内置;badge/横幅通道经 overrides(extension)
    onConflicts: (count) => {
      console.info('[cloudAutoSync] 未裁决同步冲突:', count)
      o.onConflicts?.(count)
    },
    // 手动合并预览确认(spec §4,T11):经 cloudSyncBridge 挂起征询 → CloudCard 的
    // MergePreviewDialog 打开,组件事件 settle 结清(取消/卸载=false,runner 记跳过态)
    onManualConfirm: (preview) => requestMergeConfirm(preview),
    // 逐源进度(spec §5 ⑥,T11):经 cloudSyncBridge → CloudCard「x/y 源完成」spinner
    onProgress: (done, total) => setSyncProgress(done, total),
    onError: (err) => console.warn('[cloudAutoSync]', err),
    ...(o.authFailureThrows
      ? {
          onAuthFailure: (msg: string, status?: number) => {
            authError = msg
            authStatus = status
          },
        }
      : {}),
  })

  // 冲突账本解决器注册（Task 15 / Critical 1）：store 可能在 setup 期仍为 null（desktop onMounted
  // 才赋值）——先尝试一次，之后由 run/runVersionedManual/onVersionedConflicts 入口与宿主
  // store 就绪点（ensureVersionedConflictResolver）懒补齐
  ensureVersionedConflictResolver()

  /** 兼容 mock runner（既有测试只实现 run）：缺失的新版方法按「不 eligible/未处理」安全降级 */
  const runVersionedManual = async (pairs?: Parameters<CloudSyncRunner['runVersionedManual']>[0]) => {
    ensureVersionedConflictResolver()
    // 观察项：前置 prune 与本次 manual 的源/草稿 pairs 一致（未保存的 primary 切换不按持久化旧源误清）
    await pruneStaleVersionedConflicts(pairs)
    return typeof runner.runVersionedManual === 'function' ? runner.runVersionedManual(pairs) : null
  }
  const isVersionedPrimarySource = async (sourceId: string) => {
    ensureVersionedConflictResolver()
    return typeof runner.isVersionedPrimarySource === 'function' ? runner.isVersionedPrimarySource(sourceId) : false
  }
  /** run 入口：懒绑定解决器 + 清理旧源幽灵冲突镜像（在 runner 轮末 onConflicts 读取账本计数前） */
  async function runWithPrune(mode?: 'auto' | 'manual' | 'pull'): Promise<void> {
    ensureVersionedConflictResolver()
    await pruneStaleVersionedConflicts()
    await runner.run(mode)
  }

  const throwAuthFailure = (): void => {
    if (authError === null) return
    // T4:凭据失效上抛 → syncScheduler 分类停轮询;status 挂错误对象(审查 I2 结构化判定优先)
    const err: Error & { status?: number } = new Error(authError)
    if (authStatus !== undefined) err.status = authStatus
    throw err
  }

  if (!o.authFailureThrows) {
    return {
      run: (mode?: 'auto' | 'manual' | 'pull') => runWithPrune(mode),
      runVersionedManual,
      isVersionedPrimarySource,
      ensureVersionedConflictResolver,
    }
  }

  return {
    async run(mode?: 'auto' | 'manual' | 'pull'): Promise<void> {
      authError = null
      authStatus = undefined
      await runWithPrune(mode)
      throwAuthFailure()
    },
    async runVersionedManual(pairs?: Parameters<CloudSyncRunner['runVersionedManual']>[0]) {
      authError = null
      authStatus = undefined
      const result = await runVersionedManual(pairs)
      throwAuthFailure()
      return result
    },
    isVersionedPrimarySource,
    ensureVersionedConflictResolver,
  }
}
