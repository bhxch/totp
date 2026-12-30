// packages/core/src/sync/versioned/engine.ts
// Task 7：版本化同步引擎主路径（apply 模式：解码预检 / 本地提交 / 快进 / 合并 / 等价去重 / 应用落地）
import { canonicalJson } from '../../cloud/canonical'
import { DEFAULT_KDF_PROFILE, type KdfProfile } from '../../crypto/kdfProfile'
import type { Vault } from '../../model'
import { RevisionGraph, synthesizeBaseSnapshot } from './dag'
import { refDeviceOf, REF_PREFIX, refKey, revisionKey } from './keys'
import { withSyncLease } from './lease'
import { buildLocalDoc, docMeta, isDirty } from './localCommit'
import { docToSnapshot, mergeState } from './mergeState'
import { decodeRevisionDoc, encodeRevisionDoc, parseRef, serializeRef } from './revisionDoc'
import { canonicalMeta, stripVaultRev } from './stamps'
import type {
  ConflictRecord,
  RevisionDoc,
  SyncMetaState,
  SyncLease,
  SyncSnapshot,
  SyncStore,
  VersionedSyncState,
} from './types'

export interface VersionedLegacyReader {
  load(): Promise<{ vaultJson: string; hash: string } | null>
}

export interface VersionedSyncSourceOpts {
  sourceId: string
  store: SyncStore
  lease: SyncLease
  password: string
  profile?: KdfProfile
  deviceId: string
  now?: () => number
  newId?: () => string
  historyWindow?: number
  mode?: 'apply' | 'pull'
  loadState(): Promise<VersionedSyncState>
  saveState(state: VersionedSyncState): Promise<void>
  loadVaultJson(): Promise<string>
  applyVaultJson(json: string): Promise<void>
  legacy?: VersionedLegacyReader
}

export type VersionedSyncResult =
  | { action: 'busy' }
  | {
      action: 'in-sync' | 'uploaded' | 'downloaded' | 'merged'
      state: VersionedSyncState
      conflicts: ConflictRecord[]
      applied: boolean
      newRevisionId?: string
    }

function compareString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function sortedUniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)].sort(compareString)
}

function sameVaultContent(a: Vault, b: Vault): boolean {
  return canonicalJson(stripVaultRev(a)) === canonicalJson(stripVaultRev(b))
}

function snapshotContentKey(snap: SyncSnapshot): string {
  return `${canonicalJson(stripVaultRev(snap.vault))}\u0000${canonicalMeta(snap)}`
}

function docContentKey(doc: RevisionDoc): string {
  return snapshotContentKey(docToSnapshot(doc))
}

function unresolvedConflicts(meta: SyncMetaState): ConflictRecord[] {
  return meta.conflicts.filter((c) => !c.resolved)
}

function stateWithHead(base: VersionedSyncState, doc: RevisionDoc): VersionedSyncState {
  return {
    format: 1,
    localHead: doc.id,
    headDoc: doc,
    workingMeta: docMeta(doc),
    legacyImportedHash: base.legacyImportedHash,
    pendingPublish: false,
  }
}

/** 写修订并回读逐字节校验（不依赖具体 SyncStore 实现自带校验）。 */
async function putRevisionVerified(store: SyncStore, key: string, bytes: Uint8Array): Promise<void> {
  await store.put(key, bytes)
  const readback = await store.get(key)
  if (readback === null || !bytesEqual(readback, bytes)) {
    throw new Error('修订上传回读校验失败')
  }
}

export async function runVersionedSync(opts: VersionedSyncSourceOpts): Promise<VersionedSyncResult> {
  const mode = opts.mode ?? 'apply'
  if (mode !== 'apply') throw new Error('版本化同步 pull 模式尚未实现')
  if (opts.legacy !== undefined) throw new Error('版本化同步旧格式导入尚未实现')
  const leased = await withSyncLease(opts.lease, opts.sourceId, () => runVersionedSyncLocked(opts))
  if (!leased.acquired) return { action: 'busy' }
  return leased.value
}

async function runVersionedSyncLocked(opts: VersionedSyncSourceOpts): Promise<VersionedSyncResult> {
  const now = opts.now ?? Date.now
  const newId = opts.newId ?? (() => crypto.randomUUID())
  const profile = opts.profile ?? DEFAULT_KDF_PROFILE

  const initialState = await opts.loadState()
  const expectedLocalHead = initialState.headDoc ? initialState.headDoc.id : null
  if (initialState.localHead !== expectedLocalHead) {
    throw new Error('版本化同步状态损坏：localHead 与 headDoc 不一致')
  }
  const vault = JSON.parse(await opts.loadVaultJson()) as Vault
  const dirty = isDirty(initialState.headDoc, initialState.workingMeta, vault)

  // ---- 1. 解码预检：脏判定成立时先在内存构建本地提交文档（暂不写盘/写云） ----
  let pendingLocalDoc: RevisionDoc | null = null
  if (dirty) {
    pendingLocalDoc = buildLocalDoc({
      id: newId(),
      createdAt: now(),
      deviceId: opts.deviceId,
      headDoc: initialState.headDoc,
      workingMeta: initialState.workingMeta,
      vault,
    })
  }

  // ---- 2. 读 refs（忽略畸形 key/ref 与指向缺失修订的 ref；损坏修订/口令错误直接抛出） ----
  const refKeys = (await opts.store.list(REF_PREFIX)).slice().sort(compareString)
  const graph = new RevisionGraph()
  const localKnownIds = new Set<string>()
  if (initialState.headDoc) {
    graph.add(initialState.headDoc)
    localKnownIds.add(initialState.headDoc.id)
  }
  if (pendingLocalDoc) {
    graph.add(pendingLocalDoc)
    localKnownIds.add(pendingLocalDoc.id)
  }
  const missingRevisions = new Set<string>()
  const getRevision = async (id: string): Promise<RevisionDoc | null> => {
    const known = graph.get(id)
    if (known) return known
    if (missingRevisions.has(id)) return null
    const bytes = await opts.store.get(revisionKey(id))
    if (bytes === null) {
      missingRevisions.add(id)
      return null
    }
    const doc = await decodeRevisionDoc(bytes, opts.password, id)
    graph.add(doc)
    return doc
  }

  const refHeadDocs = new Map<string, RevisionDoc>()
  let ownRefHead: string | null = null
  for (const key of refKeys) {
    const deviceId = refDeviceOf(key)
    if (deviceId === null) {
      console.warn(`[versionedSync] 忽略畸形 ref key：${key}`)
      continue
    }
    const bytes = await opts.store.get(key)
    if (bytes === null) continue
    const ref = parseRef(bytes)
    if (ref === null) {
      console.warn(`[versionedSync] 忽略无法解析的 ref：${key}`)
      continue
    }
    if (deviceId === opts.deviceId) ownRefHead = ref.head
    const head = await getRevision(ref.head)
    if (head === null) {
      console.warn(`[versionedSync] 忽略指向不存在修订的 ref：${key} -> ${ref.head}`)
      continue
    }
    refHeadDocs.set(head.id, head)
  }

  // 沿 parents 向上 BFS 补齐祖先：仅当存在非本地已知的 ref 头（远端有新头/自己 ref 前移）时才需要；
  // 稳态（所有 ref 头均为本地已知头）不发起任何 revisions GET（INV-4）。远端头分支与本地头分支
  // 双向补齐，直到触达已入图节点或历史截断（缺父容忍）。任何解码错误在本地提交前抛出。
  const hasExternalHead = [...refHeadDocs.keys()].some((id) => !localKnownIds.has(id))
  if (hasExternalHead) {
    const queue: string[] = []
    const expanded = new Set<string>()
    const enqueueParents = (doc: RevisionDoc): void => {
      if (expanded.has(doc.id)) return
      expanded.add(doc.id)
      for (const parent of doc.parents) queue.push(parent)
    }
    for (const doc of refHeadDocs.values()) enqueueParents(doc)
    if (initialState.headDoc) enqueueParents(initialState.headDoc)
    if (pendingLocalDoc) enqueueParents(pendingLocalDoc)
    while (queue.length > 0) {
      const id = queue.pop()!
      if (graph.get(id) !== undefined) continue
      const doc = await getRevision(id)
      if (doc === null) continue
      enqueueParents(doc)
    }
  }

  // ---- 3. 本地提交（预检全部通过后才执行）：写修订→回读校验→写本端 ref→保存状态 ----
  let state = initialState
  let headDoc: RevisionDoc | null = initialState.headDoc
  let newRevisionId: string | undefined
  let localCommit = false
  if (pendingLocalDoc !== null) {
    const doc = pendingLocalDoc
    const bytes = await encodeRevisionDoc(doc, opts.password, profile)
    await putRevisionVerified(opts.store, revisionKey(doc.id), bytes)
    await opts.store.put(refKey(opts.deviceId), serializeRef(doc.id, doc.createdAt))
    state = stateWithHead(initialState, doc)
    await opts.saveState(state)
    headDoc = doc
    newRevisionId = doc.id
    localCommit = true
  }

  // ---- 4. 判定：未包含的远端头（去掉本端头祖先/等同者，再剪掉互为祖先的冗余头） ----
  const localHeadId = headDoc ? headDoc.id : null
  const candidates = [...refHeadDocs.keys()]
    .filter((id) => localHeadId === null || !graph.isAncestor(id, localHeadId))
    .sort(compareString)
  const remoteIds = candidates.filter(
    (id) => !candidates.some((other) => other !== id && graph.isAncestor(id, other)),
  )
  const localClean = !dirty && !initialState.pendingPublish

  // ---- 5a. 无未合并远端头 ----
  if (remoteIds.length === 0) {
    const result: VersionedSyncResult = {
      action: localCommit ? 'uploaded' : 'in-sync',
      state,
      conflicts: unresolvedConflicts(state.workingMeta),
      applied: false,
    }
    if (newRevisionId !== undefined) result.newRevisionId = newRevisionId
    return result
  }

  // ---- 5b. 快进：单远端头、本地干净且本端头为其祖先（或无本地头） ----
  if (
    remoteIds.length === 1 &&
    localClean &&
    (localHeadId === null || graph.isAncestor(localHeadId, remoteIds[0]!))
  ) {
    const remoteDoc = graph.get(remoteIds[0]!)!
    const vaultChanged = !sameVaultContent(remoteDoc.vault, vault)
    if (vaultChanged) await opts.applyVaultJson(JSON.stringify(remoteDoc.vault))
    if (ownRefHead !== remoteDoc.id) {
      await opts.store.put(refKey(opts.deviceId), serializeRef(remoteDoc.id, now()))
    }
    const nextState = stateWithHead(state, remoteDoc)
    await opts.saveState(nextState)
    return {
      action: 'downloaded',
      state: nextState,
      conflicts: unresolvedConflicts(nextState.workingMeta),
      applied: vaultChanged,
    }
  }

  // ---- 6. 合并：本地头与全部未包含远端头去重后按修订 id 升序逐项 fold ----
  // （临时修订节点的 parents 取已处理前缀；最终合并修订 parents 为全部头去重排序）
  const equalityDocs = new Map<string, RevisionDoc>()
  if (headDoc) equalityDocs.set(headDoc.id, headDoc)
  for (const [id, doc] of refHeadDocs) equalityDocs.set(id, doc)

  const headIds = sortedUniqueStrings([...(headDoc ? [headDoc.id] : []), ...remoteIds])
  const heads = headIds.map((id) => graph.get(id)!)
  const maxGeneration = Math.max(...heads.map((d) => d.generation))
  const maxLogicalTime = Math.max(...heads.map((d) => d.logicalTime))
  let accDoc: RevisionDoc = heads[0]!
  let mergedSnapshot: SyncSnapshot = docToSnapshot(accDoc)
  let provisionalCounter = 0
  for (let i = 1; i < heads.length; i++) {
    const nextDoc = heads[i]!
    const lcaIds = graph.lowestCommonAncestors(accDoc.id, nextDoc.id)
    const base = synthesizeBaseSnapshot(graph, lcaIds)
    mergedSnapshot = mergeState(base, docToSnapshot(accDoc), docToSnapshot(nextDoc)).snapshot
    if (i < heads.length - 1) {
      let pid = `pending-merge-${provisionalCounter++}`
      while (graph.get(pid) !== undefined) pid = `pending-merge-${provisionalCounter++}`
      const provisional: RevisionDoc = {
        format: 1,
        id: pid,
        parents: sortedUniqueStrings(heads.slice(0, i + 1).map((d) => d.id)),
        deviceId: opts.deviceId,
        generation: maxGeneration + 1,
        logicalTime: maxLogicalTime + 1,
        createdAt: now(),
        vault: mergedSnapshot.vault,
        tombstones: mergedSnapshot.tombstones,
        conflicts: mergedSnapshot.conflicts,
        stamps: mergedSnapshot.stamps,
      }
      graph.add(provisional)
      accDoc = provisional
    }
  }

  // ---- 7a. 等价去重：结果与已读头内容相同 → 不自造修订，指向内容相同的头中 id 最小者 ----
  const mergedKey = snapshotContentKey(mergedSnapshot)
  let adopted: RevisionDoc | null = null
  for (const id of [...equalityDocs.keys()].sort(compareString)) {
    const doc = equalityDocs.get(id)!
    if (docContentKey(doc) === mergedKey) {
      adopted = doc
      break
    }
  }
  if (adopted !== null) {
    const vaultChanged = !sameVaultContent(adopted.vault, vault)
    if (vaultChanged) await opts.applyVaultJson(JSON.stringify(adopted.vault))
    if (ownRefHead !== adopted.id) {
      await opts.store.put(refKey(opts.deviceId), serializeRef(adopted.id, now()))
    }
    const nextState = stateWithHead(state, adopted)
    await opts.saveState(nextState)
    return {
      action: 'merged',
      state: nextState,
      conflicts: unresolvedConflicts(nextState.workingMeta),
      applied: vaultChanged,
    }
  }

  // ---- 7b. 发布合并修订：parents 为全部头去重排序，先修订后 ref，再落地并保存 ----
  const mergeDoc: RevisionDoc = {
    format: 1,
    id: newId(),
    parents: headIds,
    deviceId: opts.deviceId,
    generation: maxGeneration + 1,
    logicalTime: maxLogicalTime + 1,
    createdAt: now(),
    vault: mergedSnapshot.vault,
    tombstones: mergedSnapshot.tombstones,
    conflicts: mergedSnapshot.conflicts,
    stamps: mergedSnapshot.stamps,
  }
  const bytes = await encodeRevisionDoc(mergeDoc, opts.password, profile)
  await putRevisionVerified(opts.store, revisionKey(mergeDoc.id), bytes)
  await opts.store.put(refKey(opts.deviceId), serializeRef(mergeDoc.id, mergeDoc.createdAt))
  const vaultChanged = !sameVaultContent(mergeDoc.vault, vault)
  if (vaultChanged) await opts.applyVaultJson(JSON.stringify(mergeDoc.vault))
  const nextState = stateWithHead(state, mergeDoc)
  await opts.saveState(nextState)
  return {
    action: 'merged',
    state: nextState,
    conflicts: unresolvedConflicts(nextState.workingMeta),
    applied: vaultChanged,
    newRevisionId: mergeDoc.id,
  }
}
