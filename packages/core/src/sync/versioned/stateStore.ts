// packages/core/src/sync/versioned/stateStore.ts
// Task 4：本地版本化同步状态密封存储（按源隔离，单键 map 经 Seal 加密）
import type { Seal } from '../../cloud/syncState'
import type { StorageAdapter } from '../../storage/adapter'
import { emptyMeta } from './stamps'
import {
  normalizeRevisionDoc,
  normalizeSyncMetaState,
  validateRevisionDoc,
  validateSyncMetaState,
} from './revisionDoc'
import type { RevisionDoc, SyncMetaState, VersionedSyncState } from './types'

export const VERSIONED_SYNC_STATE_KEY = 'cloudSyncStateV2'

export function emptyVersionedSyncState(): VersionedSyncState {
  return {
    format: 1,
    localHead: null,
    headDoc: null,
    workingMeta: emptyMeta(),
    legacyImportedHash: null,
    pendingPublish: false,
    pendingApplyDoc: null,
    pendingApplyBaseHash: null,
    pendingApplyLegacyHash: null,
    gcUndecodableSeen: [],
  }
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
}

function isNonEmptyString(x: unknown): x is string {
  return typeof x === 'string' && x.length > 0
}

/** 严格校验单源持久状态；缺省旧字段按默认值补齐，任何形状非法返回 null（调用方回落空状态） */
function parseStoredState(x: unknown): VersionedSyncState | null {
  if (!isRecord(x)) return null
  if (x.format !== undefined && x.format !== 1) return null

  const localHead = x.localHead === undefined ? null : x.localHead
  if (localHead !== null && !isNonEmptyString(localHead)) return null

  const rawHeadDoc = x.headDoc === undefined ? null : x.headDoc
  let headDoc: RevisionDoc | null = null
  if (rawHeadDoc !== null) {
    try {
      validateRevisionDoc(rawHeadDoc)
      headDoc = normalizeRevisionDoc(rawHeadDoc)
    } catch {
      return null
    }
  }

  // localHead 与 headDoc 必须一致：不一致视为损坏状态（load 回落空状态，不静默接受错配基线）
  if (localHead !== (headDoc ? headDoc.id : null)) return null

  const rawMeta = x.workingMeta === undefined ? emptyMeta() : x.workingMeta
  let workingMeta: SyncMetaState
  try {
    validateSyncMetaState(rawMeta)
    workingMeta = normalizeSyncMetaState(rawMeta)
  } catch {
    return null
  }

  const legacyImportedHash = x.legacyImportedHash === undefined ? null : x.legacyImportedHash
  if (legacyImportedHash !== null && typeof legacyImportedHash !== 'string') return null

  const pendingPublish = x.pendingPublish === undefined ? false : x.pendingPublish
  if (typeof pendingPublish !== 'boolean') return null

  // pull 两步持久化待应用文档（旧状态缺省 null）：形状严格校验，待应用文档与基线 hash 必须成对出现
  const rawPendingDoc = x.pendingApplyDoc === undefined ? null : x.pendingApplyDoc
  let pendingApplyDoc: RevisionDoc | null = null
  if (rawPendingDoc !== null) {
    try {
      validateRevisionDoc(rawPendingDoc)
      pendingApplyDoc = normalizeRevisionDoc(rawPendingDoc)
    } catch {
      return null
    }
  }
  const rawPendingBaseHash = x.pendingApplyBaseHash === undefined ? null : x.pendingApplyBaseHash
  if (rawPendingBaseHash !== null && !isNonEmptyString(rawPendingBaseHash)) return null
  const rawPendingLegacyHash = x.pendingApplyLegacyHash === undefined ? null : x.pendingApplyLegacyHash
  if (rawPendingLegacyHash !== null && typeof rawPendingLegacyHash !== 'string') return null
  if (pendingApplyDoc === null && (rawPendingBaseHash !== null || rawPendingLegacyHash !== null)) return null
  if (pendingApplyDoc !== null && rawPendingBaseHash === null) return null

  // GC 待确认不可解码集合：旧状态缺省空数组；排序去重保证持久化确定性
  const rawGcSeen = x.gcUndecodableSeen === undefined ? [] : x.gcUndecodableSeen
  if (!Array.isArray(rawGcSeen) || !rawGcSeen.every(isNonEmptyString)) return null
  const gcUndecodableSeen = [...new Set(rawGcSeen)].sort()

  return {
    format: 1,
    localHead,
    headDoc,
    workingMeta,
    legacyImportedHash,
    pendingPublish,
    pendingApplyDoc,
    pendingApplyBaseHash: rawPendingBaseHash,
    pendingApplyLegacyHash: rawPendingLegacyHash,
    gcUndecodableSeen,
  }
}

export async function loadVersionedSyncState(
  adapter: StorageAdapter,
  sourceId: string,
  seal?: Seal,
): Promise<VersionedSyncState> {
  let raw: string | null
  try {
    raw = await adapter.get(VERSIONED_SYNC_STATE_KEY)
  } catch {
    return emptyVersionedSyncState()
  }
  if (!raw) return emptyVersionedSyncState()
  let parsed: unknown
  try {
    parsed = JSON.parse(seal ? await seal.unseal(raw) : raw)
  } catch (err) {
    // 换 DEK/损坏：按源回落缺省，不抛错阻断同步；显式告警便于排查（仅 sourceId + 错误类别，不含密文/明文/原始错误消息）
    console.warn(
      `[versionedSync] 版本化同步状态解密或解析失败，按源回落空状态（sourceId=${sourceId}, error=${err instanceof Error ? err.name : typeof err}）`,
    )
    return emptyVersionedSyncState()
  }
  if (!isRecord(parsed)) {
    console.warn(`[versionedSync] 版本化同步状态包非对象，按源回落空状态（sourceId=${sourceId}）`)
    return emptyVersionedSyncState()
  }
  if (parsed[sourceId] === undefined) return emptyVersionedSyncState()
  const state = parseStoredState(parsed[sourceId])
  if (state === null) {
    console.warn(`[versionedSync] 版本化同步状态形状非法，按源回落空状态（sourceId=${sourceId}）`)
    return emptyVersionedSyncState()
  }
  return state
}

export async function saveVersionedSyncState(
  adapter: StorageAdapter,
  sourceId: string,
  state: VersionedSyncState,
  seal?: Seal,
): Promise<void> {
  let bag: Record<string, unknown> = {}
  try {
    const raw = await adapter.get(VERSIONED_SYNC_STATE_KEY)
    if (raw) {
      const decoded = seal ? await seal.unseal(raw) : raw
      const parsed: unknown = JSON.parse(decoded)
      if (isRecord(parsed)) bag = parsed
    }
  } catch (err) {
    // 旧包读取/解密失败将从空包重建（其它源状态随之丢失）：显式告警便于排查，不记录任何密文/明文
    console.warn(
      `[versionedSync] 版本化同步状态旧包读取失败，将从空包重建（sourceId=${sourceId}, error=${err instanceof Error ? err.name : typeof err}）`,
    )
    bag = {}
  }
  bag[sourceId] = state
  const plain = JSON.stringify(bag)
  await adapter.set(VERSIONED_SYNC_STATE_KEY, seal ? await seal.seal(plain) : plain)
}
