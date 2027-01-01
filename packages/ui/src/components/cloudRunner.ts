/**
 * 云同步 runner（宿主侧编排，desktop/extension 双端共享）：把启用的源+凭据对组装为 core
 * syncMultipleTargets 输入并执行（rev 逻辑时钟编排，T9 全量改造）。守护与裁定：
 * - single-flight（spec §5 ④）：cloudSyncShared 模块级共享链串行化 run()（R1：CloudCard 手动直调
 *   同走此链）——手动到来时自动在跑则排队合并执行，不丢弃不并发；跨宿主（desktop 与 extension
 *   同时写云）不额外加锁，由 rev 模型天然裁决；
 * - 仅解锁会话内执行（锁定/无 secret 记 null 跳过态直接 return），跳过态可观测裁定不变；
 * - auto 内容门（spec §1.3 内容门持久化）：持久化「解密后 vault JSON 规范化 contentHashVault」基线
 *   （loadContentHash/saveContentHash，跨会话/页面重开生效，取代旧实例内存 sha256 字节门）；
 *   门命中降级 pull-only 轮（零写云、远端基线去重、in-sync 零处理——保持下载可达性，终审 Fix2：
 *   desktop 唯一云触发是 auto，全静默短路使闲置端永远收不到对端变更）；仅全部目标确定结果才刷新
 *   基线，部分失败置 null 强制下轮全流程重试（防门吸收部分失败成静默僵死）；
 *   manual/pull 不设门（manual 成功后同样刷新）；
 * - manual 预览确认（spec §4）：先 mode:'preview' 只读跑一轮（core preview 零写云/零副本/零 state
 *   推导），任一目标 merged 时经 onManualConfirm 以预览摘要征询（缺省=直接执行，T11 接入真对话框）；
 *   false 中止本轮记跳过态，true 重跑 mode:'apply'（预览是只读的，落盘以 apply 轮为准）；
 * - pull 通道（extension 跟随，pull-only）：对每源走 syncWithCloudRev 只读形态（mode:'preview'，
 *   永不 put、永不存副本）——in-sync/uploaded（云端无对象/本地领先，收敛归推送通道）零处理；
 *   downloaded/merged 都只 persistAdopted 不写云。state 回写语义（本地写盘非云端写）：
 *   downloaded → base=采纳内容（与 core apply 推导同语义，下轮起 in-sync 稳定态）；merged →
 *   base=null——合并结果只在本地、远端仍是合并前内容，base=null 使下一轮推送通道按「云端未动、
 *   本地已改」纯上传把合并结果收敛上云（若 base=合并结果，远端旧内容会被误判「云端较新」把本地
 *   合并结果回退覆盖，丢本地变更）；merged 冲突记录经 onMergeConflicts 交宿主入库提示；
 * - 冲突强提示（spec §4）：apply 轮产出的 EntryConflict[] 经 onMergeConflicts 交宿主持久化，
 *   每轮结束 onConflicts(conflictCount()) 对账 badge/横幅（0=清除）；冲突副本仍经 saveConflictBackup
 *   落盘（Promise 原样交回 core await，副本失败=该目标同步失败，审查 I9 安全序不变）；
 * - onProgress 逐源进度（spec §6 ⑥）：core 串行编排——包装目标 i 的 backend，其首个后端调用到来
 *   即知目标 0..i-1 已完成（发 (i,total)），轮末补 (total,total)；preview 轮同样推进；
 * - keep 源 outcome=uploaded 后 enforceRemoteRetention 远端滚动删除（逐源隔离，结果经
 *   onRetentionDeleted 交宿主记录）不变；
 * - 单目标失败由 core 编排隔离（outcome=null + error），仅全程意外抛错才走 onError。
 * - 版本化 primary 路由（Task 14）：启用 + primary + retention=overwrite + 非 local + 白名单 provider +
 *   宿主提供非空租约（makeSyncLease）且版本化 deps 齐备的源走 core syncVersionedPrimaryAndReplicas
 *   （v2 引擎 + 旧 replica 收敛，二选一互斥）；其余源（keep/replica/非白名单/无租约/deps 缺失）沿用
 *   既有 syncMultipleTargets/pullAll 旧路径不变。v2 无 manual 预览/确认门；本地落盘全部经编排
 *   applyVaultJson（=persistAdopted）完成，返回后不按 adopted 二次 persist；primary 旧 SourceSyncState
 *   仅首次迁移只读 baseSnapshot（不写，旧键保留供回退），replica 仍走旧 SourceSyncState；旧单对象只读经 legacy reader 导入。
 *   auto 内容门命中时若 primary 可走 v2 → 以 pull 模式执行（零写云、仍能拉到对端新头，R-01）。
 */
import {
  contentHashVault, isAuthError, isAuthErrorCode, isVersionedPrimaryCandidate, isVersionedPrimaryEligible,
  openBackupEnvelope, resolveObjectPath, syncMultipleTargets, syncVersionedPrimaryAndReplicas, syncWithCloudRev,
  versionedHistoryWindowFor,
  type BackupSource, type CloudBackend, type CloudCred, type ConflictBackupResult, type ConflictRecord,
  type EntryConflict, type KdfProfile, type MultiTargetInput, type RevSyncOutcome, type SourceSyncState,
  type SyncLease, type SyncLeaseHandle, type SyncStore, type TargetResult, type VersionedLegacyReader,
  type VersionedPrimaryAndReplicasResult, type VersionedSyncState,
} from '@totp/core'
import {
  CLOUD_ACTION_STATUS_KEYS, actionStatusLabelKey, allTargetsSettled, buildSyncTargets, errorDigest,
  latestKeepPath, runExclusive, runKeepRetention,
} from './cloudSyncShared'
import type { VersionedManualSyncResult } from './cloudPlatform'

/** 手动合并预览摘要（onManualConfirm 入参）：T11 差异预览对话框消费 */
export interface ManualMergePreview {
  /** 预览轮合并产出的条目冲突（仅预览未落盘——确认中止则随之丢弃） */
  conflicts: EntryConflict[]
  /** 任一合并目标走了两方合并降级（远端祖先校验失败） */
  mergeDegraded: boolean
  /** 合并目标显示名（多个以 '; ' 连接；deps.sourceName 缺省回退源 id） */
  sourceName: string
}

export interface CloudRunnerDeps {
  /** 锁定态：锁定或无 secret 时自动触发直接跳过 */
  isLocked(): boolean
  /** 会话口令（null=无） */
  getSecret(): string | null
  /** 当前 vault JSON 快照 */
  getVaultJson(): string
  /** 启用源与其凭据对（宿主装配：元数据自 backupSources、凭据自保管区 credsCache；锁定态凭据缺失自然为空） */
  loadSources(): Promise<Array<{ source: BackupSource; cred: CloudCred }>>
  /** 该源 rev 基线（core loadSyncState；spec §1.2 SourceSyncState），无记录 → 空状态。
   *  seal 装配（baseSnapshot DEK 静态保护）为宿主职责 */
  loadSyncState(sourceId: string): Promise<SourceSyncState>
  /** 该源 rev 基线持久化（core saveSyncState；编排返回 states 逐源回写，失败源=原样幂等） */
  saveSyncState(sourceId: string, state: SourceSyncState): Promise<void>
  /** 本机设备标识（core loadDeviceId 持久 UUID，写入 v3 sync 头） */
  deviceId(): Promise<string>
  /** auto 内容门持久基线：上次成功同步的规范化内容 hash（contentHashVault 口径，剔除顶层 rev——
   *  F8 水位随加密落盘推进，非 vault 内容；spec §1.3；null=无基线必同步）。
   *  跨实例/跨会话生效——页面重开内容未变不再盲目全量推拉 */
  loadContentHash(): Promise<string | null>
  /** 内容门基线持久化：全部目标确定结果=final 内容 hash；部分失败=null（清除，强制下轮重试） */
  saveContentHash(h: string | null): Promise<void>
  /** 凭据 → backend 实例。生产=core 五工厂 dispatch；测试=注入 fake。sourceId 供宿主 onCredChange 回存定位源 */
  makeBackend(cred: CloudCred, sourceId?: string): CloudBackend
  /** 采纳云端/合并版本后整体替换本地存储（生产=store.replaceAllOp） */
  persistAdopted(json: string): Promise<void>
  /** 冲突副本落盘（key=源 id）；缺省则丢弃副本提示。审查 I9：返回 Promise 原样经 core 编排
   *  await——写盘拒绝 → 该目标同步失败（不采纳远端、不回推覆盖云端），本地旧内容在无副本落盘
   *  的情况下不被覆盖；返回文件名（desktop saveConflictBackupToDir 形态）时随 outcome 透传 */
  saveConflictBackup?(key: string, bytes: Uint8Array): ConflictBackupResult
  /** KDF 档位（备份设置所选，信封生成用）；缺省 balanced */
  kdfProfile?: () => KdfProfile
  /** keep 源滚动删除完成回调（sourceId=显示名（deps.sourceName 解析，缺省回退源 id）；deleted=实际删除
   *  份数；-1=后端不支持，宿主降级提示）；缺省忽略 */
  onRetentionDeleted?(sourceId: string, deleted: number): void
  /** 源 id → 显示名（审查 I4：宿主从源列表取 name，取不到回退 id）。recordStatus summary 与
   *  onRetentionDeleted 提示统一用显示名，避免新建源的 uuid 直接上屏；缺省直接用源 id */
  sourceName?(id: string): string
  /** 「上次自动同步」状态记录（design §4.1：desktop 写 localStorage / extension 写 storage.local 的 cloudAutoStatus）。
   *  三态（批 4）：true=成功 / false=失败 / null=跳过（锁定/无 secret/空目标/手动合并被拒；跳过态可观测裁定） */
  recordStatus?(ok: boolean | null, summary: string): void
  /** 状态摘要翻译器（D2 抽串）：宿主注入（i18n.global.t 同签名），key 见 common.json cloudRunner.*。
   *  摘要随 recordStatus 持久化，翻译发生在记录时（locale 切换不改已落盘摘要，与手动卡状态行同限制） */
  t(key: string, params?: Record<string, unknown>): string
  /** 手动合并预览确认（spec §4）：任一目标 merged 时以预览摘要征询；缺省=直接执行（宿主 T11 接入对话框）。
   *  返回 false 中止本轮（recordStatus 记跳过态），true 重跑 apply */
  onManualConfirm?(preview: ManualMergePreview): Promise<boolean>
  /** 逐源进度（spec §6 ⑥）：done=已完成目标数，total=参与目标数 */
  onProgress?(done: number, total: number): void
  /** 冲突强提示（spec §4 badge/横幅）：每轮结束对账，值为未裁决冲突数（宿主自 store conflictCount
   *  闭包读取）；0=冲突全部裁决或无冲突，提示随之清除 */
  onConflicts?(count: number): void
  /** 未裁决冲突数读取器（宿主自 store conflictCount 闭包提供；缺省按 0 上报） */
  conflictCount?(): number
  /** [可选·版本化同步] v2 未裁决冲突数读取器（宿主自 store.versionedConflictCount 账本闭包提供）。
   *  提供时 onConflicts 以账本值为准（镜像完成后宿主账本即计数源，裁决后即时反映）；缺省沿用
   *  最近一轮 v2 结果内存计数 versionedOpenConflictCount（独立 runner/测试场景） */
  versionedConflictCount?(): number
  /** apply 轮产出的条目冲突入库（宿主桥 store.addMergeConflictsOp 持久化，T11 裁决列表消费）；
   *  fire-and-forget：入库失败不影响同步结果（下轮合并重报） */
  onMergeConflicts?(conflicts: EntryConflict[]): void
  onError?(err: unknown): void
  /** [可选] 云凭据失效通知（跨端同步 T4）：任一目标凭据失效（401/403，结构化 status 或消息定界
   *  匹配，见 core isAuthError）时回调——err 为消息原文，status 为错误对象携带的数字状态码
   *  （CloudHttpError 才有，缺省 undefined）。core 编排对目标级失败不抛错（outcome=null + error），
   *  宿主调度器无法经 reject 感知，经此钩子感知后暂停自动跟随；缺省不回调（desktop 零影响） */
  onAuthFailure?(err: string, status?: number): void
  /** [可选·版本化同步] 凭据 → 版本化 SyncStore（宿主=core createSyncStore）；sourceId 供 OAuth onCredChange 回存定位源；
   *  缺省不启用 v2（回退旧路径） */
  makeSyncStore?(cred: CloudCred, sourceId?: string): SyncStore
  /** [可选·版本化同步] 按源跨上下文同步租约工厂（扩展=Web Locks / 桌面=Tauri）；返回 null（宿主缺锁
   *  API）或抛错 → 该源不满足 v2 准入，整源回退旧同步路径；缺省同不 eligible */
  makeSyncLease?(sourceId: string): SyncLease | null
  /** [可选·版本化同步] 该源 v2 持久状态（core loadVersionedSyncState；seal 装配为宿主职责） */
  loadVersionedState?(sourceId: string): Promise<VersionedSyncState>
  /** [可选·版本化同步] 该源 v2 持久状态回写（core saveVersionedSyncState） */
  saveVersionedState?(sourceId: string, state: VersionedSyncState): Promise<void>
  /** [可选·版本化同步] primary v2 未裁决冲突记录（open ConflictRecord[]）+ 所属 primary 源 id 回调
   *  （fire-and-forget；Task 15 接入宿主冲突账本镜像；缺省 no-op） */
  onVersionedConflicts?(records: ConflictRecord[], sourceId?: string): void
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** 凭据失效的目标判定（审查 I2）：结构化 errorStatus 优先（core multiTarget 自 CloudHttpError 透传），
 *  缺失按消息定界形式兜底（core isAuthError 的字符串分支） */
function isAuthFailureTarget(x: TargetResult): boolean {
  return x.outcome === null && x.error !== undefined
    && (typeof x.errorStatus === 'number' ? isAuthErrorCode(x.errorStatus) : isAuthError(new Error(x.error)))
}

/** backend 包装：该目标首个后端调用到来时回调一次（core 串行编排 ⇒ 目标 0..i-1 已完成，即进度语义），
 *  其余行为原样委托（onCredChange/listBackups 可选成员保真透传）。 */
function instrumentBackend(b: CloudBackend, onFirst: () => void): CloudBackend {
  let fired = false
  const once = (): void => {
    if (!fired) {
      fired = true
      onFirst()
    }
  }
  const backend: CloudBackend = {
    id: b.id,
    put: async (path, data) => {
      once()
      return b.put(path, data)
    },
    get: async (path) => {
      once()
      return b.get(path)
    },
    delete: async (path) => {
      once()
      return b.delete(path)
    },
    exists: async (path) => {
      once()
      return b.exists(path)
    },
  }
  if (b.onCredChange) backend.onCredChange = (cred) => b.onCredChange!(cred)
  if (b.listBackups) {
    backend.listBackups = async () => {
      once()
      return b.listBackups!()
    }
  }
  return backend
}

type MultiTargetRun = Awaited<ReturnType<typeof syncMultipleTargets>>
type VersionedRun = Awaited<ReturnType<typeof syncVersionedPrimaryAndReplicas>>
/** v2 primary 已结算结果（排除 busy：busy 走跳过态提前返回） */
type SettledVersionedResult = Exclude<NonNullable<VersionedPrimaryAndReplicasResult['primaryResult']>, { action: 'busy' }>

type EnabledPair = { source: BackupSource; cred: CloudCred }

/** v2 一轮的派发结果：handled=本轮由 v2 处理（含 busy 跳过态）；fallback=租约不可用，调用方本轮落回旧路径 */
interface VersionedRunResult {
  outcome: 'handled' | 'fallback'
  /** recordStatus 的 ok 语义（busy 跳过态为 null；fallback 不使用） */
  ok: boolean | null
  /** ok=false 时的错误摘要（primary 或 replica 失败首因），供手动入口卡内失败提示 */
  error?: string
}

interface VersionedContext {
  primary: EnabledPair
  replicas: EnabledPair[]
  lease: SyncLease
}

/** 失败目标状态文案（legacy/v2 同口径）：失败（错误摘要单行截 60）；无消息仅「失败」 */
function failedLabel(t: CloudRunnerDeps['t'], error: string | undefined): string {
  const msg = errorDigest(error ?? '')
  return msg ? `${t('cloudRunner.failed')}（${msg}）` : t('cloudRunner.failed')
}

/** v2 结果凭据失效判定：primary 失败（结构化 primaryErrorStatus 优先，缺失按消息定界兜底）→
 *  replica 目标级失败（与 legacy isAuthFailureTarget 同口径）；均无命中返回 null */
/** fire-and-forget 通知安全包装：同步抛错/异步拒绝均只告警，不得中断后续 state/内容门基线回写 */
function safeNotify(fn: () => unknown): void {
  try {
    const r = fn()
    if (r !== null && typeof r === 'object' && typeof (r as { then?: unknown }).then === 'function') {
      void Promise.resolve(r).catch((err) => console.warn('[cloudRunner] 异步回调失败', err))
    }
  } catch (err) {
    console.warn('[cloudRunner] 回调失败', err)
  }
}

function versionedAuthFailure(r: VersionedPrimaryAndReplicasResult): { message: string; status?: number } | null {
  if (r.primaryResult === null && r.primaryError !== undefined) {
    const status = r.primaryErrorStatus
    const auth = status !== undefined ? isAuthErrorCode(status) : isAuthError(new Error(r.primaryError))
    if (auth) return { message: r.primaryError, ...(status !== undefined ? { status } : {}) }
  }
  for (const x of r.replica?.results ?? []) {
    if (!isAuthFailureTarget(x)) continue
    return { message: x.error!, ...(x.errorStatus !== undefined ? { status: x.errorStatus } : {}) }
  }
  return null
}

/** runner 对外句柄（run=自动/手动/跟随轮；后两项供 CloudCard 手动入口与旧式重置救济判定） */
export interface CloudSyncRunner {
  run(mode?: 'auto' | 'manual' | 'pull'): Promise<void>
  /** CloudCard 手动同步入口：eligible v2 primary → 执行 v2 manual apply（无预览确认门、不写旧对象/旧状态）
   *  并返回 { ok }；不 eligible/租约不可用回退 → 返回 null（调用方走既有旧手动流程，零副作用）。
   *  pairs=卡内当前（可能未保存）启用源与凭据草稿对；缺省用宿主持久化源/凭据 */
  runVersionedManual(pairs?: EnabledPair[]): Promise<VersionedManualSyncResult | null>
  /** 旧式重置（pushEnvelope 覆盖旧对象）救济前置判定：sourceId 是否当前 eligible v2 primary */
  isVersionedPrimarySource(sourceId: string): Promise<boolean>
}

export function createCloudSyncRunner(deps: CloudRunnerDeps): CloudSyncRunner {
  /** 显示名解析：sourceName 提供时用宿主名称，否则回退源 id（审查 I4） */
  const displayName = (id: string): string => deps.sourceName?.(id) ?? id

  /** v2 primary 未裁决冲突计数（最近一轮非 busy v2 结果；onConflicts 与宿主 legacy conflictCount 相加
   *  对账总提示数）。回退旧路径/租约不可用/切换 primary 时归零，避免旧源计数残留或双计。 */
  let versionedOpenConflictCount = 0
  let versionedPrimaryId: string | null = null
  const resetVersionedTracking = (): void => {
    versionedOpenConflictCount = 0
    versionedPrimaryId = null
  }
  /** 切换 primary：旧源的未裁决计数不得带入新源 */
  const trackPrimary = (sourceId: string): void => {
    if (versionedPrimaryId === sourceId) return
    versionedPrimaryId = sourceId
    versionedOpenConflictCount = 0
  }
  // 合计未裁决数 = legacy conflictCount + v2 计数：宿主提供 versionedConflictCount（账本闭包）时以
  // 账本为计数源（after mirror / 裁决后即时准确，且不再叠加内存计数防双计）；缺省用内存跟踪值
  const v2ConflictCount = (): number =>
    deps.versionedConflictCount !== undefined ? deps.versionedConflictCount() : versionedOpenConflictCount
  const onConflictsCount = (): number => (deps.conflictCount?.() ?? 0) + v2ConflictCount()

  const versionedDepsReady = (): boolean =>
    deps.makeSyncStore !== undefined &&
    deps.makeSyncLease !== undefined &&
    deps.loadVersionedState !== undefined &&
    deps.saveVersionedState !== undefined

  /** 租约可用性探测（busy 判定用）：缺省（未实现）视为可用；try/catch 包住，false 或抛错视为不可用 → 回退旧路径 */
  const leaseIsAvailable = async (lease: SyncLease): Promise<boolean> => {
    if (typeof lease.isAvailable !== 'function') return true
    try {
      return Boolean(await lease.isAvailable())
    } catch {
      return false
    }
  }

  /** 版本化 primary 路由判定：core 源侧候选（无租约）+ 租约工厂返回非空租约 + core 最终准入。
   *  任一不满足返回 null（调用方沿用既有 syncMultipleTargets/pullAll 旧路径，语义不变）。 */
  async function resolveVersioned(pairs: EnabledPair[]): Promise<VersionedContext | null> {
    if (!versionedDepsReady()) return null
    const primary = pairs.find((p) => p.source.enabled && p.source.role === 'primary')
    if (!primary) return null
    const src = primary.source
    // core 导出的无租约候选判定（单一来源）；不满足时不为该源申请租约/建 store
    if (!isVersionedPrimaryCandidate(src, src.kind)) return null
    let lease: SyncLease | null | undefined
    try {
      lease = deps.makeSyncLease!(src.id)
    } catch {
      lease = null
    }
    const hasLease = lease != null
    if (!isVersionedPrimaryEligible(src, src.kind, hasLease) || lease == null) return null
    return {
      primary,
      replicas: pairs.filter((p) => p.source.enabled && p.source.role === 'replica'),
      lease,
    }
  }

  /**
   * 版本化 primary 同步（v2 引擎 + 旧 replica 收敛，core syncVersionedPrimaryAndReplicas 编排）。
   * - apply=推拉落盘；pull=只读云（零云写，本地合并/pending 照常落地），replica 走 preview 零写；
   * - 本地落盘全部经编排 applyVaultJson（=persistAdopted）完成，返回后不得按 adopted 二次 persist；
   * - primary 旧 SourceSyncState 仅首次迁移只读 baseSnapshot（不写，旧键保留供回退）；replica 仍走旧 loadSyncState/saveSyncState；
   * - 旧单对象只读经 legacy reader（后端 GET resolveObjectPath → openBackupEnvelope 解 v2/v3 →
   *   contentHashVault）在租约内、访问 refs/revisions 前导入；写侧只走 SyncStore 命名空间。
   * - 先在本层取得租约再构造 backend/store/replica targets（keep 源 latestKeepPath 延迟至租约后）：
   *   busy/租约不可用时零云请求零后端/store 工厂调用；busy 且 isAvailable()=false → 本轮 fallback 旧路径。
   */
  async function runVersioned(ctx: VersionedContext, mode: 'apply' | 'pull', secret: string, vaultJson: string): Promise<VersionedRunResult> {
    const { primary, replicas, lease } = ctx
    const total = 1 + replicas.length
    const settleProgress = (): void => deps.onProgress?.(total, total)

    // 预取租约（engine 内 withSyncLease 经 heldLease 适配直接成功；真实释放由本层 finally 负责）
    let handle: SyncLeaseHandle | null = null
    let acquireThrew = false
    try {
      handle = await lease.acquire(primary.source.id)
    } catch {
      acquireThrew = true
    }
    if (handle == null) {
      if (!acquireThrew && await leaseIsAvailable(lease)) {
        // 租约被另一上下文持有：零后端构造/零云请求/零状态推导，记跳过态（与锁定/无口令同口径）
        trackPrimary(primary.source.id)
        deps.recordStatus?.(null, deps.t('cloudRunner.busy'))
        settleProgress()
        return { outcome: 'handled', ok: null }
      }
      // 租约后端不可用/调用失败（K-05）：本轮回退既有旧同步路径（调用方继续 legacy，不记跳过态）
      return { outcome: 'fallback', ok: null }
    }
    if (!(await leaseIsAvailable(lease))) {
      // 租约实现声明不可用（isAvailable false/抛错，如静态降级租约）但意外返回句柄：与 busy/不可用判定统一按
      // 不可用回退旧路径（释放句柄，零后续构造/请求），与 isVersionedPrimarySource/重置判定同口径
      try {
        await handle.release()
      } catch { /* 释放失败不影响回退 */ }
      return { outcome: 'fallback', ok: null }
    }

    try {
      const primaryBackend = deps.makeBackend(primary.cred, primary.source.id)
      const store = deps.makeSyncStore!(primary.cred, primary.source.id)
      // replica 目标组装复用既有 buildSyncTargets（keep 源 readPath/时间戳写路径语义不变；primary 不参与）
      // 此处已在租约内：keep 源 latestKeepPath 的名单请求不会发生在 busy 判定之前
      const replicaInputs = replicas.length === 0
        ? []
        : await buildSyncTargets({
            pairs: replicas,
            makeBackend: (cred, id) => deps.makeBackend(cred, id),
            loadState: (id) => deps.loadSyncState(id),
          })
      // 逐源进度：replica i 首个后端调用到来 = primary 与 0..i-1 replica 已完成（core 串行编排）
      const wrappedReplicas = replicaInputs.map((input, i) => ({
        ...input,
        backend: instrumentBackend(input.backend, () => deps.onProgress?.(1 + i, total)),
      }))
      const legacyPath = resolveObjectPath(primary.cred)
      const legacy: VersionedLegacyReader = {
        async load() {
          const bytes = await primaryBackend.get(legacyPath)
          if (bytes === null) return null
          let env: unknown
          try {
            env = JSON.parse(new TextDecoder().decode(bytes))
          } catch {
            throw new Error('旧格式对象无效：信封 JSON 无法解析')
          }
          let oldJson: string
          try {
            oldJson = await openBackupEnvelope(env, secret)
          } catch (err) {
            // 错口令（英文底层错误）映射为既有中文合并失败文案（与 legacy 编排同口径，便于 UI/状态分类）
            if (err instanceof Error && err.message === 'bad password or corrupted backup') {
              throw new Error('云端备份口令不匹配，无法合并——请确认口令或手动下载处理')
            }
            throw err
          }
          // M-02：仅首次迁移（v2 尚无 headDoc）时提供旧 SourceSyncState.baseSnapshot 供
          // 本地非空场景三方合并；后续轮旧对象变更走无父来源降级合并，不再读旧状态。
          let baseSnapshot: string | null = null
          const v2State = await deps.loadVersionedState!(primary.source.id)
          if (v2State.headDoc === null) {
            baseSnapshot = (await deps.loadSyncState(primary.source.id)).baseSnapshot
          }
          return { vaultJson: oldJson, hash: await contentHashVault(oldJson), baseSnapshot }
        },
      }
      // engine 内仍需 acquire：交已获租约的适配句柄（不再真实 acquire，避免同 key 二次抢占被拒）
      const heldLease: SyncLease = { acquire: async () => ({ release: async () => {} }) }
      let r: VersionedRun
      try {
        r = await syncVersionedPrimaryAndReplicas({
          primary: { key: primary.source.id, source: primary.source, cred: primary.cred, backend: primaryBackend },
          replicas: wrappedReplicas,
          store,
          vaultJson,
          password: secret,
          profile: deps.kdfProfile?.(),
          deviceId: await deps.deviceId(),
          lease: heldLease,
          mode,
          // 按 primary provider 能力选择历史窗口（Gist 单 gist 300 文件/1MB 限制 → 24，其余 64）
          historyWindow: versionedHistoryWindowFor(primary.source.kind),
          loadVersionedState: (id) => deps.loadVersionedState!(id),
          saveVersionedState: (id, state) => deps.saveVersionedState!(id, state),
          // 编排已对 primary 采纳/合并与 replica 推进 final 全部调用 applyVaultJson（不可再二次 persist）
          applyVaultJson: deps.persistAdopted,
          legacy,
          onConflictBackup: (key, bytes) => deps.saveConflictBackup?.(key, bytes),
        })
      } catch (err) {
        settleProgress()
        throw err
      }
      const result = await finishVersioned(r, primary, replicaInputs, mode, lease)
      if (result.outcome === 'handled') settleProgress()
      return result
    } finally {
      try {
        await handle.release()
      } catch { /* 释放失败不掩盖同步结果/原始异常（K-06） */ }
    }
  }

  /** v2 结果收尾：冲突回调 / replica 旧状态回写与 keep 保留 / 内容门基线 / 凭据失效 / 状态摘要。
   *  返回 outcome（busy 且租约不可用 → fallback 旧路径；其余 handled）与 ok 语义。 */
  async function finishVersioned(
    r: VersionedRun,
    primary: EnabledPair,
    replicaInputs: MultiTargetInput[],
    mode: 'apply' | 'pull',
    lease: SyncLease,
  ): Promise<VersionedRunResult> {
    const rawPrimary = r.primaryResult
    trackPrimary(primary.source.id)
    if (rawPrimary !== null && rawPrimary.action === 'busy') {
      // 编排返回 busy（runner 预取租约路径下仅 mock/非常规编排；真实 busy 在 runVersioned 预取处已处理）：
      // 探测租约可用性——不可用回退旧路径；可用记跳过态
      if (!(await leaseIsAvailable(lease))) return { outcome: 'fallback', ok: null }
      deps.recordStatus?.(null, deps.t('cloudRunner.busy'))
      return { outcome: 'handled', ok: null }
    }
    const primaryResult = rawPrimary as SettledVersionedResult | null
    const replica = r.replica
    const replicaResults = replica?.results ?? []
    // v2 primary 未裁决冲突（open）→ 宿主镜像回调（Task 15 接入冲突账本；fire-and-forget）
    if (primaryResult !== null) {
      versionedOpenConflictCount = primaryResult.conflicts.length
      safeNotify(() => deps.onVersionedConflicts?.(primaryResult.conflicts, primary.source.id))
    }
    // replica 旧路径条目冲突入库（与 legacy 通道同口径；fire-and-forget，回调抛错不中断后续回写）
    if (replica !== null && replica.conflicts.length > 0) safeNotify(() => deps.onMergeConflicts?.(replica.conflicts))
    // replica 旧 SourceSyncState 回写 + keep 源滚动删除（仅 apply；primary 旧状态键保持不动）
    let stateWriteFailed = false
    if (mode === 'apply' && replica !== null) {
      for (const t of replicaInputs) {
        // 活动 replica 的 states 恒有键（syncReplicaTargets 成功/失败均回写 t.key）
        const st = replica.states[t.key]!
        try {
          await deps.saveSyncState(t.key, st)
        } catch {
          stateWriteFailed = true
        }
      }
      await runKeepRetention(replicaInputs, replica.results, (id, deleted) => deps.onRetentionDeleted?.(displayName(id), deleted))
    }
    // 内容门基线（仅 apply；pull 轮与 legacy pullAll 同口径不推门，避免 pending 合并被门永久吸收）：
    // 全部目标确定结果且基线回写无失败 → final 内容 hash；否则 null 强制下轮全量重试（防门吸收部分失败）
    if (mode === 'apply') {
      const allSettled = primaryResult !== null && (replica === null || allTargetsSettled(replica.results)) && !stateWriteFailed
      try {
        await deps.saveContentHash(allSettled ? await contentHashVault(r.finalVaultJson) : null)
      } catch { /* 基线落盘失败：保留下轮重试 */ }
    }
    // 凭据失效（primaryErrorStatus 结构化优先，消息定界兜底；replica 目标级失败同 legacy 判定）
    const auth = versionedAuthFailure(r)
    if (auth !== null) {
      if (auth.status !== undefined) deps.onAuthFailure?.(auth.message, auth.status)
      else deps.onAuthFailure?.(auth.message)
    }
    // 失败目标全量现场（与 legacy apply 同口径）
    if (primaryResult === null) {
      console.error('[cloudRunner]', displayName(primary.source.id), 'failed:', r.primaryError, r.primaryErrorStatus)
    }
    for (const x of replicaResults) {
      if (!x.outcome) console.error('[cloudRunner]', displayName(x.key), 'failed:', x.error, x.errorStatus)
    }
    // summary 逐源拼接（primary 前、replica 后；文案沿用 cloudRunner.action.*；pull 通道 uploaded/in-sync
    // 统一记「已是最新」——pull-only 通道不推送，与 legacy pullAll 同口径；pull 新生成本地待发布修订
    // 用显式 action=pending 记「待上传」，不误报「已上传」）
    const labels: string[] = []
    if (primaryResult === null) {
      labels.push(`${displayName(primary.source.id)}: ${failedLabel(deps.t, r.primaryError)}`)
    } else {
      // pull-only 通道不推送：pull 下的 uploaded（云端无对象/本地领先）记「已是最新」；pending
      // （本地生成待发布修订、零云写）用专用动作文案，避免误报「已上传」
      const action = primaryResult.action
      const key = action === 'pending'
        ? 'cloudRunner.action.pending'
        : action === 'uploaded'
          ? CLOUD_ACTION_STATUS_KEYS[mode === 'pull' ? 'in-sync' : 'uploaded']
          : CLOUD_ACTION_STATUS_KEYS[action]
      labels.push(`${displayName(primary.source.id)}: ${deps.t(key)}`)
    }
    for (const x of replicaResults) {
      labels.push(`${displayName(x.key)}: ${replicaResultLabel(x, mode)}`)
    }
    const ok = primaryResult !== null && allTargetsSettled(replicaResults)
    deps.recordStatus?.(ok, labels.join('; '))
    let error: string | undefined
    if (!ok) {
      if (primaryResult === null) {
        error = r.primaryError ?? 'primary failed'
      } else {
        const failedReplica = replicaResults.find((x) => !x.outcome || x.convergeError)
        error = failedReplica?.error ?? failedReplica?.convergeError ?? 'replica failed'
      }
    }
    return { outcome: 'handled', ok, ...(error !== undefined ? { error } : {}) }
  }

  const replicaResultLabel = (x: TargetResult, mode: 'apply' | 'pull'): string => {
    if (!x.outcome) return failedLabel(deps.t, x.error)
    if (mode === 'pull' && (x.outcome.action === 'in-sync' || x.outcome.action === 'uploaded')) {
      return deps.t(CLOUD_ACTION_STATUS_KEYS['in-sync'])
    }
    return deps.t(actionStatusLabelKey(x.outcome))
  }

  /**
   * 跟随拉取（pull-only 通道，extension popup/options）：对每源走 syncWithCloudRev 只读形态
   * （mode:'preview'——零 put、零副本、零 state 推导），在预览结果上做本通道专属的本地落盘：
   * - in-sync：云端与基线一致/内容等价（对端重推同内容）→ 零处理；
   * - uploaded（preview）：云端无对象（首推属推通道职责，不代劳）或本地领先（本通道不推送，
   *   收敛归推送通道）→ 零处理；
   * - downloaded：采纳远端（persistAdopted）+ state{remoteRev, base=采纳内容}——本地未动才走到
   *   此分支，采纳无损；下轮起 rev/内容双一致 → in-sync 稳定态；
   * - merged：本地也动过 → 采纳合并结果 + state{remoteRev, base=null}（base 语义见文件头注释：
   *   让下一轮推送通道把合并结果按纯上传收敛上云）+ 冲突记录交宿主入库。
   * 逐源隔离：单源失败（网络/口令/采纳落盘）不动该源 state（下轮重做），不中断其余源；
   * 凭据失效经 onAuthFailure 上抛（宿主转 reject → 调度器停轮询，与推拉通道同口径）。
   */
  async function pullAll(secret: string): Promise<void> {
    const vaultJson = deps.getVaultJson()
    const pairs = (await deps.loadSources()).filter((p) => p.source.enabled)
    if (pairs.length === 0) {
      deps.recordStatus?.(null, deps.t('cloudRunner.noSources'))
      return
    }
    // 版本化 primary 路由（Task 14）：eligible → v2 pull（只读云/零云写，本地合并 pending 照常落地，
    // replica 走 preview 零写）；不 eligible 或租约不可用回退 → 下方既有 pull-only 循环不变
    const versioned = await resolveVersioned(pairs)
    if (versioned !== null) {
      const result = await runVersioned(versioned, 'pull', secret, vaultJson)
      if (result.outcome === 'handled') return
    }
    resetVersionedTracking() // 走旧路径：v2 未裁决计数归零（切回 v2 时重新累计）
    let current = vaultJson // 多源顺序处理：某源采纳后，其余源的「本地内容」以采纳后的最新值为准（同 core 收敛口径）
    const labels: string[] = []
    let authErr: { message: string; status?: number } | null = null
    // F10(B9/S4)：ok 语义如实——本通道无 TargetResult 结构（syncWithCloudRev 单源形态），以逐源
    // 失败标记聚合，与 apply 通道 allTargetsSettled 同构：任一源失败（异常/防御分支）记 false
    let allSettled = true
    for (const { source, cred } of pairs) {
      try {
        const backend = deps.makeBackend(cred, source.id)
        const path = source.retention.type === 'keep' ? await latestKeepPath(backend) : resolveObjectPath(cred)
        if (path === null) {
          labels.push(`${displayName(source.id)}: ${deps.t(CLOUD_ACTION_STATUS_KEYS['in-sync'])}`)
          continue
        }
        const state = await deps.loadSyncState(source.id)
        const o = await syncWithCloudRev({
          backend,
          path,
          vaultJson: current,
          password: secret,
          profile: deps.kdfProfile?.(),
          state,
          deviceId: await deps.deviceId(),
          mode: 'preview', // 只读形态：永不写云端、永不存副本（pull-only 的存在意义）
        })
        if (o.action === 'in-sync' || o.action === 'uploaded') {
          labels.push(`${displayName(source.id)}: ${deps.t(CLOUD_ACTION_STATUS_KEYS['in-sync'])}`)
          continue
        }
        const applied = o.appliedVaultJson
        if (applied === undefined) {
          // 防御：downloaded/merged 预览必带采纳内容，缺省按本源失败（下轮重做）
          allSettled = false
          labels.push(`${displayName(source.id)}: ${deps.t('cloudRunner.failed')}`)
          continue
        }
        if (applied !== current) {
          // 采纳落盘失败=本源失败（rejection 进 catch），state 不回写 → 下轮自动重拉
          await deps.persistAdopted(applied)
          current = applied
        }
        await deps.saveSyncState(source.id, {
          ...state,
          lastKnownRemoteRev: o.remoteRev ?? state.lastKnownRemoteRev,
          baseSnapshot: o.action === 'downloaded' ? applied : null,
        })
        if (o.action === 'merged' && o.conflicts?.length) safeNotify(() => deps.onMergeConflicts?.(o.conflicts ?? []))
        labels.push(`${displayName(source.id)}: ${deps.t(actionStatusLabelKey(o))}`)
      } catch (err) {
        allSettled = false
        if (authErr === null && isAuthError(err)) {
          const status = (err as { status?: unknown }).status
          authErr = { message: errMsg(err), status: typeof status === 'number' ? status : undefined }
        }
        labels.push(`${displayName(source.id)}: ${deps.t('cloudRunner.failed')}`)
      }
    }
    if (authErr !== null) {
      // status 缺省保持单参调用形态（向后兼容既有宿主/测试）；结构化 status 有值才透传第二参
      if (authErr.status !== undefined) deps.onAuthFailure?.(authErr.message, authErr.status)
      else deps.onAuthFailure?.(authErr.message)
    }
    deps.recordStatus?.(allSettled, labels.join('; '))
  }

  /**
   * 一轮多目标同步。apply=落盘/推导/通知全套；preview=整轮只读（core 侧零写零推导，runner 侧
   * 也不落任何盘面），返回编排结果供 manual 确认流消费。返回 null=空源跳过态（已记 recordStatus）。
   */
  async function runTargets(
    mode: 'apply' | 'preview',
    secret: string,
    preloaded?: EnabledPair[],
    skipVersioned = false,
  ): Promise<MultiTargetRun | null> {
    const vaultJson = deps.getVaultJson()
    const pairs = preloaded ?? (await deps.loadSources()).filter((p) => p.source.enabled)
    if (pairs.length === 0) {
      deps.recordStatus?.(null, deps.t('cloudRunner.noSources'))
      return null
    }
    // 版本化 primary 路由（Task 14）：仅 apply 轮判定（preview 为旧路径 manual 确认流专用；可走 v2 的
    // 源在 runOnce manual 入口已直接走 v2 apply，无预览/确认门）。eligible → v2 编排并返回 null
    // （调用方 apply 轮不使用返回值）；不 eligible/租约不可用回退 → 下方既有 syncMultipleTargets 流程原样不变
    if (mode === 'apply') {
      if (!skipVersioned) {
        const versioned = await resolveVersioned(pairs)
        if (versioned !== null) {
          const result = await runVersioned(versioned, 'apply', secret, vaultJson)
          if (result.outcome === 'handled') return null
        }
      }
      resetVersionedTracking() // 走旧路径：v2 未裁决计数归零
    }
    const total = pairs.length
    // targets 组装收敛至 cloudSyncShared（R1）：keep 源 readPath 读/写分离、path 解析、基线装载
    // 与 CloudCard 手动直调通道共用同一实现（手动通道由此补上 readPath，消除行为分叉）
    const inputs = await buildSyncTargets({
      pairs,
      makeBackend: (cred, id) => deps.makeBackend(cred, id),
      loadState: (id) => deps.loadSyncState(id),
    })
    // 逐源进度挂点（spec §6 ⑥）：首目标开始不发 0（无信息量），i≥1 的首个后端调用到来发 (i,total)
    const wrapped = inputs.map((input, i) =>
      i === 0 ? input : { ...input, backend: instrumentBackend(input.backend, () => deps.onProgress?.(i, total)) },
    )
    // 轮末进度经 finally 发（S2）：编排抛错（如 no primary target）也必须结清进度条，
    // 否则 CloudCard spinner 滞留至下一成功轮
    let r: MultiTargetRun
    try {
      r = await syncMultipleTargets({
        targets: wrapped,
        vaultJson,
        password: secret,
        deviceId: await deps.deviceId(),
        // 审查 I9：saveConflictBackup 的 Promise 原样交回 core（syncWithCloudRev await 该回调），
        // 写盘拒绝 → 该目标同步失败（outcome=null + error），防止无本地副本时照常采纳远端并回推；
        // preview 模式 core 恒不调用（只读）
        onConflictBackup: (key, bytes) => deps.saveConflictBackup?.(key, bytes),
        profile: deps.kdfProfile?.(),
        mode,
      })
    } finally {
      deps.onProgress?.(total, total)
    }
    if (mode === 'preview') return r

    // ---- 以下为 apply 专属落盘与通知（preview 的 states 为入参原样，宿主不得持久化）----
    // 采纳先于基线回写（审查裁定）：persistAdopted 失败则本轮 states 一并不落盘，下轮基线
    // 缺失/为旧值 → 自动重试下载/合并；若先写基线，失败会使下轮全线 in-sync，云端较新版本永远
    // 不再被自动下载（静默僵持无自愈）
    if (r.adopted) await deps.persistAdopted(r.finalVaultJson)
    // 条目冲突入库（spec §3/§4）：fire-and-forget——宿主 store.addMergeConflictsOp 持久化供 T11
    // 裁决列表消费；入库失败（含在途锁定 seal 抛错）只损失本轮提示，下轮合并重报
    if (r.conflicts.length > 0) safeNotify(() => deps.onMergeConflicts?.(r.conflicts))
    // 回写各源 rev 基线：states 恒含参与源（失败源=原样，回写幂等；无 primary 时 core 抛错走 catch 不及此）。
    // per-source 隔离（在途锁定裁定）：宿主 seal 于 lock() 后抛 'vault locked' → 该源跳过基线回写
    // （下轮按旧基线重做，与 persistAdopted 失败同语义），不中断其余源、不上溢为整轮失败
    let stateWriteFailed = false
    for (const t of inputs) {
      const st = r.states[t.key]
      if (!st) continue
      try {
        await deps.saveSyncState(t.key, st)
      } catch {
        stateWriteFailed = true
      }
    }
    // keep 源滚动删除（基线回写后执行；复用原 backend 实例）：逐源隔离与 uploaded 过滤收敛至
    // cloudSyncShared.runKeepRetention（R1，与手动卡同构共享）；清理抛错仅损失本轮（下轮重试），
    // 不改写该源 uploaded 结果、不中断其余源清理与最终 summary
    await runKeepRetention(inputs, r.results, (id, deleted) => deps.onRetentionDeleted?.(displayName(id), deleted))
    // 内容门基线刷新（spec §1.3）：仅当全部目标拿到确定结果（outcome 非 null 且无 convergeError）
    // 且基线回写无失败 才以 finalVaultJson 刷新；否则置 null——下轮不被门短路，失败目标按全量重比
    // 自愈重试，防部分失败/在途锁定被门吸收成静默僵死。落盘失败不毁本轮结果（基线残留最多让下轮
    // 多做一次同步）
    const allSettled = allTargetsSettled(r.results) && !stateWriteFailed
    try {
      await deps.saveContentHash(allSettled ? await contentHashVault(r.finalVaultJson) : null)
    } catch { /* 基线落盘失败：保留下轮重试 */ }
    // T4 凭据失效分类（审查 I2 结构化）：目标级失败不抛错，宿主调度器无从感知——结构化 errorStatus
    // 优先，消息定界匹配兜底，命中上抛钩子（GDrive 403 配额类无法在 HTTP 层区分，同判见 core isAuthError）；
    // status 缺省保持单参调用形态（向后兼容既有宿主/测试）
    const authTarget = r.results.find(isAuthFailureTarget)
    if (authTarget?.error !== undefined) {
      if (authTarget.errorStatus !== undefined) deps.onAuthFailure?.(authTarget.error, authTarget.errorStatus)
      else deps.onAuthFailure?.(authTarget.error)
    }
    // summary 动作文案（D2 i18n；merged 降级换专用文案——R1 文案表收敛 cloudSyncShared）：单目标
    // 失败（outcome=null）摘要并入错误消息（截 60 字符）；源显示名（审查 I4）。
    // F10(B9)：ok 语义如实——任一源失败（outcome=null）或收敛失败（convergeError）记 false；
    // summary 逐源拼接（含失败源文案）不变。「部分失败仍 ok=true」为既有缺陷语义，随本修复废止
    // spec §4.3（2026-10-06）：失败目标摘要并入错误消息（截 60 字符，与 CloudCard trunc 同量级），
    // 结构化状态码已在消息内（CloudHttpError 形态）；逐失败目标 console.error 全量现场
    const failLabel = (x: TargetResult): string => {
      if (x.outcome) return deps.t(actionStatusLabelKey(x.outcome))
      // R2-M3：归一空白+截断下沉 cloudSyncShared.errorDigest（CloudHttpError message 内嵌 \n
      // 的 bodySnippet 前缀），与手动卡 trunc 共用单一口径
      return failedLabel(deps.t, x.error)
    }
    for (const x of r.results) {
      if (!x.outcome) console.error('[cloudRunner]', displayName(x.key), 'failed:', x.error, x.errorStatus)
    }
    deps.recordStatus?.(allTargetsSettled(r.results), r.results.map((x) => `${displayName(x.key)}: ${failLabel(x)}`).join('; '))
    return r
  }

  async function runOnce(mode: 'auto' | 'manual' | 'pull'): Promise<void> {
    try {
      // 跳过态可观测（批 4 裁定）：锁定/无 secret/空目标是「用户需要知道的原因」，return 前记 null 跳过态。
      // summary 仅存原因文本，不携带「跳过：」前缀——前缀由宿主格式化按 ok=null 拼装（label 拼装职责单一）。
      // 写入频率自审：调度器防抖 10s / 到点 ≥15min（pull 轮询 3min），每次触发事件至多写一条，量级可接受
      if (deps.isLocked()) {
        deps.recordStatus?.(null, deps.t('cloudRunner.lockedVault'))
        return
      }
      const secret = deps.getSecret()
      if (secret === null) {
        deps.recordStatus?.(null, deps.t('cloudRunner.noSecret'))
        return // 自动触发只在解锁会话内
      }
      if (mode === 'pull') {
        await pullAll(secret)
        return
      }
      const vaultJson = deps.getVaultJson()
      // auto 内容门（spec §1.3 持久化）：持久基线命中且明文内容未变 → 降级执行 pull-only 轮
      // （终审 Fix2/I-2：门命中不再直接 return 全静默——desktop 唯一云触发是 auto，全静默使
      // 闲置端永远收不到对端变更（downloaded 分支不可达），状态行记「内容未变」误导，同类回归面
      // 即当年 C1 把门挪到下载前。pullAll 为 runner 内既有只读形态：零写云、远端基线去重、
      // in-sync 零处理；不推门基线（pull 轮失败不推门语义一致）——采纳使本地内容前进后门自然
      // 未命中，下一轮完整推拉轮收敛并自愈刷新基线）。门未命中保持完整推拉轮不变；
      // manual/pull 不设门（pull 的去重是预览判定的内容比对）
      if (mode === 'auto') {
        const baseline = await deps.loadContentHash()
        if (baseline !== null && (await contentHashVault(vaultJson)) === baseline) {
          await pullAll(secret)
          return
        }
      }
      let skipVersioned = false
      if (mode === 'manual') {
        // 版本化 primary 无预览/确认门（设计裁决：v2 合并结果直接应用，手动与后台一致）：版本化 deps
        // 齐备时先探明 primary 是否可走 v2，eligible 直接 v2 apply；否则（ineligible/租约不可用）沿用
        // 下方旧路径 manual 流（预读的 pairs 传给 preview，保持旧路径 loadSources 次数语义不变）
        let previewPairs: EnabledPair[] | undefined
        if (versionedDepsReady()) {
          const pairs = (await deps.loadSources()).filter((p) => p.source.enabled)
          const versioned = await resolveVersioned(pairs)
          if (versioned !== null) {
            const result = await runVersioned(versioned, 'apply', secret, vaultJson)
            if (result.outcome === 'handled') return
          }
          previewPairs = pairs
          skipVersioned = true // 本 manual 轮已判定（v2 已处理/不可用），后续 apply 直接走旧路径
        }
        resetVersionedTracking()
        // 手动合并预览确认（spec §4）：先只读预览，任一目标 merged 才征询；无 onManualConfirm（缺省）
        // =直接执行。确认 false 中止本轮记跳过态（预览只读，本地/云端零痕迹）；true 重跑 apply 落盘
        const pv = await runTargets('preview', secret, previewPairs)
        if (pv === null) return // 空源跳过态已记录
        const mergedResults = pv.results.filter((x) => x.outcome?.action === 'merged')
        if (mergedResults.length > 0 && deps.onManualConfirm) {
          const ok = await deps.onManualConfirm({
            conflicts: pv.conflicts,
            mergeDegraded: mergedResults.some((x) => x.outcome?.mergeDegraded === true),
            sourceName: mergedResults.map((x) => displayName(x.key)).join('; '),
          })
          if (!ok) {
            deps.recordStatus?.(null, deps.t('cloudRunner.manualSkipped'))
            return
          }
        }
      }
      await runTargets('apply', secret, undefined, skipVersioned)
    } catch (err) {
      deps.onError?.(err)
      deps.recordStatus?.(false, errMsg(err).slice(0, 100))
    }
  }

  // single-flight（spec §5 ④）：runExclusive 共享链串行化（R1 收敛至 cloudSyncShared 模块级单链）——
  // 手动到来时自动在跑则排队合并执行，不丢弃不并发（取代旧实例闭包 chain；CloudCard 手动直调
  // 同走此链，与 auto/manual/pull 各轮互斥）。各轮返回 promise 独立 settle：前轮意外失败不传染
  // 排队轮（链上吞错仅用于衔接，单轮错误已在 runOnce 内转 onError/recordStatus）。
  // 每轮结束（无论成败）对账冲突强提示：badge/横幅随宿主实时未裁决数亮/清（spec §4）
  const run = (mode: 'auto' | 'manual' | 'pull' = 'auto'): Promise<void> =>
    runExclusive(async () => {
      await runOnce(mode).finally(() => {
        // 冲突强提示对账：宿主 legacy 未裁决数 + 最近一轮 v2 未裁决数（旧路径/回退/切源时已归零，防残留双计）
        deps.onConflicts?.(onConflictsCount())
      })
    })

  /** CloudCard 手动同步入口：eligible v2 primary 走与 runner 同一套 resolveVersioned/runVersioned（同一
   *  single-flight 链、同收尾通知）；不 eligible 或租约不可用回退返回 null（零副作用，调用方走旧手动流程）。 */
  async function runVersionedManual(overridePairs?: EnabledPair[]): Promise<VersionedManualSyncResult | null> {
    if (deps.isLocked() || deps.getSecret() === null || !versionedDepsReady()) return null
    return runExclusive(async () => {
      // 卡内草稿对（CloudCard 当前 enabled/role/retention/凭据草稿）优先；缺省回落宿主持久化源/凭据
      const pairs = overridePairs !== undefined
        ? overridePairs.filter((p) => p.source.enabled)
        : (await deps.loadSources()).filter((p) => p.source.enabled)
      if (pairs.length === 0) {
        resetVersionedTracking()
        return null
      }
      const resolved = await resolveVersioned(pairs)
      // 与 fallback/重置判定统一：租约声明不可用（isAvailable false/抛错）→ 不视为 v2 可用，交回旧流程
      const versioned = resolved !== null && await leaseIsAvailable(resolved.lease) ? resolved : null
      if (versioned === null) {
        resetVersionedTracking()
        return null
      }
      const secret = deps.getSecret()
      if (secret === null) return null
      let result: VersionedManualSyncResult | null = null
      try {
        const outcome = await runVersioned(versioned, 'apply', secret, deps.getVaultJson())
        if (outcome.outcome !== 'handled') {
          resetVersionedTracking()
        } else if (outcome.ok === true) {
          result = { ok: true }
        } else if (outcome.ok === null) {
          result = { ok: false, reason: 'busy' }
        } else {
          result = {
            ok: false,
            reason: 'failed',
            ...(outcome.error !== undefined ? { detail: outcome.error } : {}),
          }
        }
      } catch (err) {
        deps.onError?.(err)
        deps.recordStatus?.(false, errMsg(err).slice(0, 100))
        result = { ok: false, reason: 'failed', detail: errMsg(err) }
      }
      if (result !== null) deps.onConflicts?.(onConflictsCount())
      return result
    })
  }

  /** 旧式重置救济判定：sourceId 是否为当前 eligible v2 primary（仅读本地源/租约工厂，不发云请求、不获取租约） */
  async function isVersionedPrimarySource(sourceId: string): Promise<boolean> {
    if (!versionedDepsReady()) return false
    try {
      const pairs = (await deps.loadSources()).filter((p) => p.source.enabled)
      if (pairs.find((p) => p.source.enabled && p.source.role === 'primary')?.source.id !== sourceId) return false
      const versioned = await resolveVersioned(pairs)
      if (versioned === null || versioned.primary.source.id !== sourceId) return false
      // 与 runVersioned fallback 判定统一：租约声明不可用（isAvailable false/抛错）时 v2 不可用 →
      // 不阻断旧式重置闭环（降级态走旧路径，重置救济应可用）
      return await leaseIsAvailable(versioned.lease)
    } catch {
      return false
    }
  }

  return { run, runVersionedManual, isVersionedPrimarySource }
}
