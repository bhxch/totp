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
//    vaultJson 入参）作为「最终内容」，若 replicas 非空则调用 syncReplicaTargets 把同一 vault 收敛到
//    各 replica 的旧单对象路径（apply -> mode 'apply'；pull -> mode 'preview'，只读零写云）。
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
import type { SyncLease, SyncStore, VersionedSyncState } from './types'

/** primary 目标输入：key 为源 id；source/cred/backend 随输入携带供宿主路由与 legacy 读取装配
 *  （编排内部只以 key 作 sourceId，经 store/lease/legacy 回调访问资源，不直接触碰 backend 路径）。 */
export interface VersionedPrimaryTarget {
  key: string
  source: BackupSource
  cred: CloudCred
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
  /** replica 收敛结果；primary busy 或无 replica 目标时为 null */
  replica: MultiTargetSyncResult | null
  /** 最终本地 vault JSON（primary 落地结果 + replica 误配置并入；pull 模式为预览并入结果） */
  finalVaultJson: string
  /** finalVaultJson 是否偏离入参 vaultJson */
  adopted: boolean
}

/** 版本化 primary 路由判定：仅启用、primary 角色、overwrite 保留、非 local、白名单 provider 且宿主
 *  提供租约的源走 v2；其余（keep / replica / disabled / 无租约 / 非白名单 / local）返回 false。 */
export function isVersionedPrimaryEligible(
  source: BackupSource,
  providerId: string,
  hasLease: boolean,
): boolean {
  return (
    source.enabled &&
    source.role === 'primary' &&
    source.retention.type === 'overwrite' &&
    source.kind !== 'local' &&
    isVersionedSyncProvider(providerId) &&
    hasLease
  )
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
    if (replicas.length === 0) return { replica: null, finalVaultJson: baseVaultJson }
    const replica = await syncReplicaTargets({
      replicas,
      vaultJson: baseVaultJson,
      password,
      profile,
      deviceId,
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
      historyWindow: opts.historyWindow,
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
      // 副本收敛/落盘异常不得吞掉 primary 原始错误：合并消息并保留原始错误为 cause
      throw new Error(
        `${fields.primaryError}；副本收敛失败：${errorMessage(applyErr)}`,
        { cause: applyErr },
      )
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

  const appliedHead = primaryResult.applied ? primaryResult.state.headDoc : null
  const primaryFinalJson = appliedHead !== null ? JSON.stringify(appliedHead.vault) : vaultJson
  const { replica, finalVaultJson } = await runReplicas(primaryFinalJson)
  return {
    primaryResult,
    replica,
    finalVaultJson,
    adopted: finalVaultJson !== vaultJson,
  }
}
