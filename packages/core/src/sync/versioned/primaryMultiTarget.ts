// packages/core/src/sync/versioned/primaryMultiTarget.ts
// Task 13：多源 core 接线——版本化 primary（v2 引擎）与旧 replica（单对象收敛）编排（设计 §7.4）。
//
// 路由条件：仅 enabled + role==='primary' + retention=overwrite + source.kind!=='local' +
// provider 在白名单（webdav/s3/gdrive/onedrive/gist）+ 宿主提供租约的源走 v2；其余源
// （keep / replica / local / 非白名单 / 无租约）由宿主回退既有 syncMultipleTargets 路径。
//
// 编排顺序（顺序不并发）：
// 1. primary 走 runVersionedSync：在源命名空间 <objectPath>.sync 内读写 refs/revisions，落地本地 vault
//    （applyVaultJson 回调），并维持版本化状态（loadVersionedState/saveVersionedState）。
// 2. primary 成功后，以其最终本地 vault（applied 且 state.headDoc 存在 → headDoc.vault；否则当前
//    vaultJson 入参）作为「最终内容」，若存在 enabled 且 role==='replica' 的目标则调用
//    syncReplicaTargets 把同一 vault 收敛到各 replica 的旧单对象路径（apply -> mode 'apply'；
//    pull -> mode 'preview'，只读零写云）。pull 模式下 replica preview 若命中云端较新且本地未动
//    （downloaded），仍按同步收敛 helper 既有误配置保护把 replica 远端两方并入 final 并经
//    applyVaultJson 落本地（零云写）——与既有 pullAll 采纳远端变更语义一致（更保守：并集不丢数据）。
//    replica 流程不读写 refs/revisions，不触碰 primary 的 syncRoot；v2 主流程不写 primary 旧单对象
//    （legacy 仅经 legacy reader 只读导入）。
// 3. primary busy（未取得租约）：原样返回 { primaryResult: { action:'busy' }, replica: null }，
//    零 replica 写入、零状态变更。
// 4. primary 失败（runVersionedSync 抛错）：不阻断 replica 收敛——沿用既有 syncMultipleTargets 语义，
//    replica 仍按本地入参 vaultJson 收敛；错误不吞：primaryResult=null 且 primaryError（及
//    CloudHttpError 的 primaryErrorStatus）随结果返回。
// 5. 本地落盘契约：applyVaultJson 由引擎在 primary 采纳/合并时调用；若 replica 收敛/预览并入改变了
//    最终 vault（finalVaultJson !== primary 最终内容），编排再调用一次 applyVaultJson(finalVaultJson)
//    保证本地与返回结果一致。宿主无需再次 persistAdopted；result.adopted 表示 finalVaultJson !==
//    入参 vaultJson（供内容门/状态摘要使用）。
import type { BackupSource } from '../../backup/sources'
import type { CloudBackend, CloudCred } from '../../cloud/backend'
import type { KdfProfile } from '../../crypto/kdfProfile'
import { isVersionedSyncProvider } from '../../cloud/syncStore'
import type { ConflictBackupResult } from '../../cloud/syncOrchestrator'
import {
  syncReplicaTargets,
  type MultiTargetInput,
  type MultiTargetSyncResult,
} from '../../cloud/multiTarget'
import {
  runVersionedSync,
  type VersionedLegacyReader,
  type VersionedSyncResult,
} from './engine'
import { versionedHistoryWindowFor } from './historyWindow'
import type { SyncLease, SyncStore, VersionedSyncState } from './types'

/** primary 目标输入：key 为源 id；source/cred/backend 随输入携带供宿主路由与 legacy reader 装配。 */
export interface VersionedPrimaryTarget {
  key: string
  source: BackupSource
  /** 仅供宿主路由/legacy reader 装配/测试携带；编排内部不直接使用（v2 写入只经 store） */
  cred: CloudCred
  /** 同 cred 对应的旧单对象 backend（宿主构造 legacy reader 用）；编排内部不直接触碰路径 */
  backend: CloudBackend
}

export interface SyncVersionedPrimaryAndReplicasOpts {
  primary: VersionedPrimaryTarget
  replicas: MultiTargetInput[]
  /** primary 的版本化对象存储（createSyncStore(primary.cred)） */
  store: SyncStore
  /** 当前本地明文 vault JSON */
  vaultJson: string
  password: string
  profile?: KdfProfile
  deviceId: string
  /** 宿主同步租约；acquire 失败 → engine 返回 busy（不触碰 store/legacy/replica） */
  lease: SyncLease
  /** 引擎模式：apply（默认，可写云）/ pull（只读云、本地 pending，replica 同步走 preview 零写） */
  mode?: 'apply' | 'pull'
  now?: () => number
  newId?: () => string
  historyWindow?: number
  loadVersionedState(id: string): Promise<VersionedSyncState>
  saveVersionedState(id: string, state: VersionedSyncState): Promise<void>
  applyVaultJson(json: string): Promise<void>
  /** 旧单对象只读读取器（仅 primary 使用；replica 永不触发） */
  legacy?: VersionedLegacyReader
  /** replica 合并冲突副本回调（透传 syncReplicaTargets；primary 的冲突以 ConflictRecord 存状态） */
  onConflictBackup?: (key: string, bytes: Uint8Array) => ConflictBackupResult
}

export interface VersionedPrimaryAndReplicasResult {
  /** primary 引擎结果；primary 抛错时为 null（错误见 primaryError） */
  primaryResult: VersionedSyncResult | null
  /** primary 抛错消息（不吞错；busy 不属于失败） */
  primaryError?: string
  /** primary 抛错对象携带数字 status（CloudHttpError）时的透传（供宿主判定凭据失效） */
  primaryErrorStatus?: number
  /** replica 收敛结果；primary busy 或无 enabled 且 role==='replica' 的目标时为 null */
  replica: MultiTargetSyncResult | null
  /** 最终本地 vault JSON（primary 落地结果 + replica 误配置并入；pull 模式为预览并入结果） */
  finalVaultJson: string
  /** finalVaultJson 是否偏离入参 vaultJson。仅供内容门基线/状态摘要/冲突提示，**宿主勿据此再次
   *  persistAdopted**：编排已对所有本地变更（primary 采纳/合并与 replica 推进 final）调用
   *  applyVaultJson，重复落盘会多推进本地 rev 并让下轮 v2 误判 dirty。 */
  adopted: boolean
}

/** 源侧版本化 primary 候选判定（不含租约）：启用、primary 角色、overwrite 保留、非 local、白名单 provider。
 *  宿主可先据此预筛（避免为必然不 eligible 的源申请租约/构造 store），再以 isVersionedPrimaryEligible
 *  结合真实 hasLease 定案——两处条件单一来源，避免宿主重复实现准入条件漂移。 */
export function isVersionedPrimaryCandidate(source: BackupSource, providerId: string): boolean {
  return (
    source.enabled &&
    source.role === 'primary' &&
    source.retention.type === 'overwrite' &&
    source.kind !== 'local' &&
    isVersionedSyncProvider(providerId)
  )
}

/** 版本化 primary 路由判定：仅启用、primary 角色、overwrite 保留、非 local、白名单 provider 且宿主
 *  提供租约的源走 v2；其余（keep / replica / disabled / 无租约 / 非白名单 / local）返回 false。 */
export function isVersionedPrimaryEligible(
  source: BackupSource,
  providerId: string,
  hasLease: boolean,
): boolean {
  return isVersionedPrimaryCandidate(source, providerId) && hasLease
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function primaryErrorFields(err: unknown): { primaryError: string; primaryErrorStatus?: number } {
  const status = (err as { status?: unknown } | null)?.status
  return {
    primaryError: errorMessage(err),
    ...(typeof status === 'number' ? { primaryErrorStatus: status } : {}),
  }
}

export async function syncVersionedPrimaryAndReplicas(
  opts: SyncVersionedPrimaryAndReplicasOpts,
): Promise<VersionedPrimaryAndReplicasResult> {
  const { primary, replicas, vaultJson, password, profile, deviceId } = opts
  const mode = opts.mode ?? 'apply'
  if (mode !== 'apply' && mode !== 'pull') {
    throw new Error(`不支持的版本化同步模式：${String(mode)}`)
  }
  if (!isVersionedPrimaryEligible(primary.source, primary.source.kind, true)) {
    throw new Error('primary 源不满足版本化同步条件')
  }

  const runReplicas = async (baseVaultJson: string): Promise<{
    replica: MultiTargetSyncResult | null
    finalVaultJson: string
  }> => {
    // 按实际参与收敛的目标判定（过滤 enabled && replica；全 disabled/非 replica 不返回空结果壳）
    const activeReplicas = replicas.filter((t) => t.source.enabled && t.source.role === 'replica')
    if (activeReplicas.length === 0) return { replica: null, finalVaultJson: baseVaultJson }
    const replica = await syncReplicaTargets({
      replicas: activeReplicas,
      vaultJson: baseVaultJson,
      password,
      profile,
      deviceId,
      // pull 模式 replica 走 preview（零云写）；若 downloaded（云端较新且本地未动）仍按 helper 既有
      // 误配置保护把 replica 远端并入 final 并落本地——与既有 pullAll 采纳远端变更一致
      mode: mode === 'pull' ? 'preview' : 'apply',
      onConflictBackup: opts.onConflictBackup,
    })
    if (replica.finalVaultJson !== baseVaultJson) {
      // replica 误配置并入/预览合并推进了 final：补一次本地落盘，保证本地与返回结果一致
      await opts.applyVaultJson(replica.finalVaultJson)
    }
    return { replica, finalVaultJson: replica.finalVaultJson }
  }

  let primaryResult: VersionedSyncResult
  try {
    primaryResult = await runVersionedSync({
      sourceId: primary.key,
      store: opts.store,
      lease: opts.lease,
      password,
      profile,
      deviceId,
      now: opts.now,
      newId: opts.newId,
      // 未显式指定时按 primary provider 能力选择（Gist 收窄窗口，其余默认 64）
      historyWindow: opts.historyWindow ?? versionedHistoryWindowFor(primary.source.kind),
      mode,
      loadState: () => opts.loadVersionedState(primary.key),
      saveState: (state) => opts.saveVersionedState(primary.key, state),
      loadVaultJson: async () => vaultJson,
      applyVaultJson: opts.applyVaultJson,
      legacy: opts.legacy,
    })
  } catch (err) {
    const fields = primaryErrorFields(err)
    let replica: MultiTargetSyncResult | null = null
    let finalVaultJson = vaultJson
    try {
      const converged = await runReplicas(vaultJson)
      replica = converged.replica
      finalVaultJson = converged.finalVaultJson
    } catch (applyErr) {
      // 副本收敛/落盘异常不得吞掉 primary 原始错误：合并消息并保留原始错误为 cause；
      // 结构化 primary status 挂到 Error.status（兼容 isAuthError/CloudHttpError 消费口径）并
      // 保留 primaryError/primaryErrorStatus 字段
      const combined = new Error(
        `${fields.primaryError}；副本收敛失败：${errorMessage(applyErr)}`,
        { cause: applyErr },
      ) as Error & { status?: number; primaryError?: string; primaryErrorStatus?: number }
      combined.primaryError = fields.primaryError
      if (fields.primaryErrorStatus !== undefined) {
        combined.status = fields.primaryErrorStatus
        combined.primaryErrorStatus = fields.primaryErrorStatus
      }
      throw combined
    }
    return {
      primaryResult: null,
      ...fields,
      replica,
      finalVaultJson,
      adopted: finalVaultJson !== vaultJson,
    }
  }

  if (primaryResult.action === 'busy') {
    // 未取得租约：零 replica 写入、零状态推导（engine 在锁内拒绝前不触碰 store/legacy）
    return { primaryResult, replica: null, finalVaultJson: vaultJson, adopted: false }
  }

  // 最终本地内容取 primary 结果的实际 headDoc.vault（含启动重放/晋升 pending 头等 applied=false 但
  // 本地内容已推进的场景）：replica 收敛基线、内容门与返回 finalVaultJson 均以此为准
  const finalHeadDoc = primaryResult.state.headDoc
  const primaryFinalJson = finalHeadDoc !== null ? JSON.stringify(finalHeadDoc.vault) : vaultJson
  const { replica, finalVaultJson } = await runReplicas(primaryFinalJson)
  return {
    primaryResult,
    replica,
    finalVaultJson,
    adopted: finalVaultJson !== vaultJson,
  }
}
