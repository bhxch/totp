// packages/core/src/sync/versioned/engine.ts
// Task 7/8：版本化同步引擎（apply/pull 双模式：解码预检 / 本地提交 / 快进 / 合并 / 等价去重 /
// 落地 / 旧格式导入 / pending 发布 / 历史清理）
import { canonicalJson } from '../../cloud/canonical'
import { DEFAULT_KDF_PROFILE, type KdfProfile } from '../../crypto/kdfProfile'
import type { Vault } from '../../model'
import { validateVaultObject } from '../../storage/vaultStore'
import { RevisionGraph, synthesizeBaseSnapshot } from './dag'
import { selectGarbageRevisions } from './gc'
import { refDeviceOf, REF_PREFIX, refKey, REV_PREFIX, revisionKey } from './keys'
import { withSyncLease } from './lease'
import { buildLocalDoc, docMeta, isDirty } from './localCommit'
import { docToSnapshot, mergeState } from './mergeState'
import { decodeRevisionDoc, encodeRevisionDoc, parseRef, serializeRef } from './revisionDoc'
import { canonicalMeta, normalizeSnapshot, snapshotFromVault, stripVaultRev } from './stamps'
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

const DEFAULT_HISTORY_WINDOW = 64
const LEGACY_STAMP_DEVICE = 'legacy-import'

interface LoadedLegacy {
  vault: Vault
  hash: string
  snapshot: SyncSnapshot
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

function canonicalDocKey(doc: RevisionDoc): string {
  return canonicalJson(doc)
}

function unresolvedConflicts(meta: SyncMetaState): ConflictRecord[] {
  return meta.conflicts.filter((c) => !c.resolved)
}

function makeState(
  doc: RevisionDoc,
  opts: { pendingPublish: boolean; legacyImportedHash: string | null },
): VersionedSyncState {
  return {
    format: 1,
    localHead: doc.id,
    headDoc: doc,
    workingMeta: docMeta(doc),
    legacyImportedHash: opts.legacyImportedHash,
    pendingPublish: opts.pendingPublish,
  }
}

function normalizeHistoryWindow(value: number | undefined): number {
  if (value === undefined) return DEFAULT_HISTORY_WINDOW
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.floor(value))
}

/** 写修订并回读逐字节校验（不依赖具体 SyncStore 实现自带校验）。 */
async function putRevisionVerified(store: SyncStore, key: string, bytes: Uint8Array): Promise<void> {
  await store.put(key, bytes)
  const readback = await store.get(key)
  if (readback === null || !bytesEqual(readback, bytes)) {
    throw new Error('修订上传回读校验失败')
  }
}

/**
 * 幂等发布修订：key 已存在时解码比对内容（同明文不同密文的重试不再覆写，保护修订不可变性），
 * 缺失时编码→PUT→回读校验。已存在但损坏/内容不一致直接拒绝覆盖。
 */
async function ensureRevisionPublished(
  store: SyncStore,
  doc: RevisionDoc,
  password: string,
  profile: KdfProfile,
): Promise<void> {
  const key = revisionKey(doc.id)
  const existing = await store.get(key)
  if (existing !== null) {
    let decoded: RevisionDoc
    try {
      decoded = await decodeRevisionDoc(existing, password, doc.id)
    } catch (err) {
      throw new Error(`修订 ${doc.id} 已存在但无法解析，拒绝覆盖：${(err as Error).message}`)
    }
    if (canonicalDocKey(decoded) !== canonicalDocKey(doc)) {
      throw new Error(`修订 ${doc.id} 已存在且内容不一致，拒绝覆盖`)
    }
    return
  }
  const bytes = await encodeRevisionDoc(doc, password, profile)
  await putRevisionVerified(store, key, bytes)
}

async function putOwnRefIfNeeded(
  store: SyncStore,
  deviceId: string,
  head: string,
  updatedAt: number,
): Promise<void> {
  const ownKey = refKey(deviceId)
  const ownBytes = await store.get(ownKey)
  const ownRef = ownBytes === null ? null : parseRef(ownBytes)
  if (ownRef !== null && ownRef.head === head) return
  await store.put(ownKey, serializeRef(head, updatedAt))
}

function freshRevisionId(newId: () => string, isTaken: (id: string) => boolean): string {
  for (let i = 0; i < 16; i++) {
    const id = newId()
    if (!isTaken(id)) return id
  }
  const base = newId()
  let counter = 0
  let candidate = `${base}-${counter}`
  while (isTaken(candidate)) {
    counter++
    candidate = `${base}-${counter}`
  }
  return candidate
}

function isEmptyLocal(vault: Vault, meta: SyncMetaState): boolean {
  const stripped = stripVaultRev(vault)
  return (
    stripped.entries.length === 0 &&
    stripped.tags.length === 0 &&
    meta.tombstones.length === 0 &&
    meta.conflicts.length === 0
  )
}

async function loadLegacyForImport(
  opts: VersionedSyncSourceOpts,
  knownHash: string | null,
): Promise<LoadedLegacy | null> {
  if (opts.legacy === undefined) return null
  const loaded = await opts.legacy.load()
  if (loaded === null) return null
  if (loaded.hash === knownHash) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(loaded.vaultJson)
  } catch {
    throw new Error('旧格式对象无效：vault JSON 无法解析')
  }
  try {
    validateVaultObject(parsed)
  } catch {
    throw new Error('旧格式对象无效：vault 结构校验失败')
  }
  return {
    vault: parsed,
    hash: loaded.hash,
    snapshot: snapshotFromVault(parsed, { logicalTime: 1, deviceId: LEGACY_STAMP_DEVICE }),
  }
}

function docFromSnapshot(opts: {
  id: string
  parents: string[]
  deviceId: string
  generation: number
  logicalTime: number
  createdAt: number
  snapshot: SyncSnapshot
}): RevisionDoc {
  return {
    format: 1,
    id: opts.id,
    parents: opts.parents,
    deviceId: opts.deviceId,
    generation: opts.generation,
    logicalTime: opts.logicalTime,
    createdAt: opts.createdAt,
    vault: opts.snapshot.vault,
    tombstones: opts.snapshot.tombstones,
    conflicts: opts.snapshot.conflicts,
    stamps: opts.snapshot.stamps,
  }
}

function minimalParents(ids: readonly string[], graph: RevisionGraph): string[] {
  const sorted = sortedUniqueStrings(ids)
  return sorted.filter(
    (id) => !sorted.some((other) => other !== id && graph.isAncestor(id, other)),
  )
}

export async function runVersionedSync(opts: VersionedSyncSourceOpts): Promise<VersionedSyncResult> {
  const mode = opts.mode ?? 'apply'
  if (mode !== 'apply' && mode !== 'pull') {
    throw new Error(`不支持的版本化同步模式：${String(mode)}`)
  }
  const leased = await withSyncLease(opts.lease, opts.sourceId, () => runVersionedSyncLocked(opts, mode))
  if (!leased.acquired) return { action: 'busy' }
  return leased.value
}

async function runVersionedSyncLocked(
  opts: VersionedSyncSourceOpts,
  mode: 'apply' | 'pull',
): Promise<VersionedSyncResult> {
  const now = opts.now ?? Date.now
  const newId = opts.newId ?? (() => crypto.randomUUID())
  const profile = opts.profile ?? DEFAULT_KDF_PROFILE
  const historyWindow = normalizeHistoryWindow(opts.historyWindow)

  let state = await opts.loadState()
  const expectedLocalHead = state.headDoc ? state.headDoc.id : null
  if (state.localHead !== expectedLocalHead) {
    throw new Error('版本化同步状态损坏：localHead 与 headDoc 不一致')
  }
  const vault = JSON.parse(await opts.loadVaultJson()) as Vault
  const dirty = isDirty(state.headDoc, state.workingMeta, vault)
  const pendingAtStart = state.pendingPublish && state.headDoc !== null

  // ---- 0. 旧格式对象读取/预校验：租约内、读取任何 refs/revisions 与任何云端写之前 ----
  const loadedLegacy = await loadLegacyForImport(opts, state.legacyImportedHash)
  let legacyHashToRecord: string | null = loadedLegacy ? loadedLegacy.hash : null
  /** 旧内容已并入即将保存的本地文档（headDoc 为空时的根/合并根，或内容与当前头规范等价）：
   *  中间的状态保存即可安全记录 hash；否则（headDoc 非空且内容不同，走合成远端头合并）须等最终状态保存。 */
  let legacyHashSafeAtNextSave: string | null = null
  let legacySynthetic: LoadedLegacy | null = null
  let pendingLocalDoc: RevisionDoc | null = null
  let pendingVaultApply = false

  if (state.headDoc === null) {
    if (loadedLegacy !== null) {
      legacyHashSafeAtNextSave = loadedLegacy.hash
      const legacySnap = loadedLegacy.snapshot
      if (isEmptyLocal(vault, state.workingMeta)) {
        // 采纳旧格式为初始根修订（stamps 用 legacy-import 合成戳）
        pendingLocalDoc = docFromSnapshot({
          id: newId(),
          parents: [],
          deviceId: opts.deviceId,
          generation: 1,
          logicalTime: 1,
          createdAt: now(),
          snapshot: legacySnap,
        })
        pendingVaultApply = !sameVaultContent(legacySnap.vault, vault)
      } else {
        const localSnap = normalizeSnapshot(
          {
            vault: stripVaultRev(vault),
            tombstones: state.workingMeta.tombstones,
            conflicts: state.workingMeta.conflicts,
            stamps: state.workingMeta.stamps,
          },
          { logicalTime: 1, deviceId: opts.deviceId },
        )
        const merged = mergeState(null, localSnap, legacySnap).snapshot
        pendingLocalDoc = docFromSnapshot({
          id: newId(),
          parents: [],
          deviceId: opts.deviceId,
          generation: 1,
          logicalTime: 1,
          createdAt: now(),
          snapshot: merged,
        })
        pendingVaultApply = !sameVaultContent(merged.vault, vault)
      }
    } else if (dirty) {
      pendingLocalDoc = buildLocalDoc({
        id: newId(),
        createdAt: now(),
        deviceId: opts.deviceId,
        headDoc: null,
        workingMeta: state.workingMeta,
        vault,
      })
    }
  } else {
    if (dirty) {
      pendingLocalDoc = buildLocalDoc({
        id: newId(),
        createdAt: now(),
        deviceId: opts.deviceId,
        headDoc: state.headDoc,
        workingMeta: state.workingMeta,
        vault,
      })
      if (mode === 'pull' && pendingAtStart) {
        // 父修订（pending 头）尚未发布：父指针改指向其已发布父链，避免悬空指向未上传的 pending 头
        pendingLocalDoc = { ...pendingLocalDoc, parents: [...state.headDoc.parents] }
      }
    }
    if (loadedLegacy !== null) {
      if (sameVaultContent(loadedLegacy.vault, state.headDoc.vault)) {
        // M-07：旧对象与当前 v2 头内容规范等价，不自造无意义修订，仅记录 hash
        legacyHashSafeAtNextSave = loadedLegacy.hash
      } else {
        legacySynthetic = loadedLegacy
      }
    }
  }

  // ---- 1. 待发布 pending 文档补发布（仅 apply 模式，BEFORE 正常对账）----
  let pendingUploaded = false
  let pendingUploadedId: string | undefined
  if (mode === 'apply' && pendingAtStart) {
    const pendingDoc = state.headDoc!
    await ensureRevisionPublished(opts.store, pendingDoc, opts.password, profile)
    await putOwnRefIfNeeded(opts.store, opts.deviceId, pendingDoc.id, now())
    state = {
      ...state,
      pendingPublish: false,
      legacyImportedHash: legacyHashSafeAtNextSave ?? state.legacyImportedHash,
    }
    await opts.saveState(state)
    pendingUploaded = true
    pendingUploadedId = pendingDoc.id
  }

  /** 最终保存状态下应写入的 legacyImportedHash：成功的旧格式处理完成后记录新 hash。 */
  const effectiveLegacyHash = (): string | null =>
    legacyHashToRecord ?? state.legacyImportedHash

  // ---- 2. 读 refs（忽略畸形 key/ref 与指向缺失修订的 ref；损坏修订/口令错误直接抛出）----
  const refKeys = (await opts.store.list(REF_PREFIX)).slice().sort(compareString)
  const graph = new RevisionGraph()
  const localKnownIds = new Set<string>()
  const cloudDocs = new Map<string, RevisionDoc>()
  if (state.headDoc) {
    graph.add(state.headDoc)
    localKnownIds.add(state.headDoc.id)
    cloudDocs.set(state.headDoc.id, state.headDoc)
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
    cloudDocs.set(doc.id, doc)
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

  // 沿 parents 向上 BFS 补齐祖先（仅当存在非本地已知的 ref 头时）：
  // 稳态（所有 ref 头均为本地已知头）不发起任何 revisions GET（INV-4）。任何解码错误在本地提交前抛出。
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
    if (state.headDoc) enqueueParents(state.headDoc)
    if (pendingLocalDoc) enqueueParents(pendingLocalDoc)
    while (queue.length > 0) {
      const id = queue.pop()!
      if (graph.get(id) !== undefined) continue
      const doc = await getRevision(id)
      if (doc === null) continue
      enqueueParents(doc)
    }
  }

  // ---- 2b. 旧对象合成远端头（headDoc 存在且内容不同）：避免与图中已有修订 id 冲突 ----
  let legacySyntheticDoc: RevisionDoc | null = null
  if (legacySynthetic !== null) {
    const id = freshRevisionId(newId, (candidate) => graph.get(candidate) !== undefined)
    legacySyntheticDoc = docFromSnapshot({
      id,
      parents: [],
      deviceId: LEGACY_STAMP_DEVICE,
      generation: 1,
      logicalTime: 1,
      createdAt: now(),
      snapshot: legacySynthetic.snapshot,
    })
    graph.add(legacySyntheticDoc)
  }

  // ---- 3. 本地提交（仅 apply 模式；预检全部通过后才执行）：写修订→回读校验→写本端 ref→保存状态 ----
  let headDoc: RevisionDoc | null = state.headDoc
  let newRevisionId: string | undefined
  let localCommit = false
  let localApplied = false
  if (pendingLocalDoc !== null && mode === 'apply') {
    const doc = pendingLocalDoc
    await ensureRevisionPublished(opts.store, doc, opts.password, profile)
    await opts.store.put(refKey(opts.deviceId), serializeRef(doc.id, doc.createdAt))
    ownRefHead = doc.id
    const vaultChanged = pendingVaultApply || !sameVaultContent(doc.vault, vault)
    if (vaultChanged) {
      await opts.applyVaultJson(JSON.stringify(doc.vault))
      localApplied = true
    }
    const nextState = makeState(doc, {
      pendingPublish: false,
      legacyImportedHash: legacyHashSafeAtNextSave ?? state.legacyImportedHash,
    })
    await opts.saveState(nextState)
    state = nextState
    headDoc = doc
    newRevisionId = doc.id
    localCommit = true
  }

  // ---- 4. 判定：本端有效头（pull 可为内存本地文档）与未包含的远端头 ----
  const localHeadDoc: RevisionDoc | null =
    mode === 'pull' ? (pendingLocalDoc ?? state.headDoc) : headDoc
  const localHeadId = localHeadDoc ? localHeadDoc.id : null
  const candidateIds = [
    ...refHeadDocs.keys(),
    ...(legacySyntheticDoc !== null ? [legacySyntheticDoc.id] : []),
  ]
  const candidates = sortedUniqueStrings(candidateIds).filter(
    (id) => localHeadId === null || !graph.isAncestor(id, localHeadId),
  )
  const remoteIds = candidates.filter(
    (id) => !candidates.some((other) => other !== id && graph.isAncestor(id, other)),
  )
  const localClean = !dirty && !state.pendingPublish

  const gcAndReturn = async (
    nextState: VersionedSyncState,
    result: VersionedSyncResult,
  ): Promise<VersionedSyncResult> => {
    if (mode === 'apply') {
      await runGcSafe(opts, nextState, historyWindow, cloudDocs, refKeys, ownRefHead, refHeadDocs)
    }
    return result
  }

  // ---- 5a. 无未合并远端头 ----
  if (remoteIds.length === 0) {
    let nextState = state
    if (mode === 'pull' && pendingLocalDoc !== null) {
      const vaultChanged = pendingVaultApply
      if (vaultChanged) await opts.applyVaultJson(JSON.stringify(pendingLocalDoc.vault))
      nextState = makeState(pendingLocalDoc, {
        pendingPublish: true,
        legacyImportedHash: effectiveLegacyHash(),
      })
      await opts.saveState(nextState)
      return {
        action: 'uploaded',
        state: nextState,
        conflicts: unresolvedConflicts(nextState.workingMeta),
        applied: vaultChanged,
        newRevisionId: pendingLocalDoc.id,
      }
    }
    if (mode === 'apply' && localCommit) {
      return gcAndReturn(state, {
        action: 'uploaded',
        state,
        conflicts: unresolvedConflicts(state.workingMeta),
        applied: localApplied,
        newRevisionId: newRevisionId!,
      })
    }
    if (mode === 'apply' && pendingUploaded) {
      return gcAndReturn(state, {
        action: 'uploaded',
        state,
        conflicts: unresolvedConflicts(state.workingMeta),
        applied: false,
        newRevisionId: pendingUploadedId!,
      })
    }
    // 无任何本地/远端变更：in-sync 零写；若旧对象等价仅需持久化 legacyImportedHash
    const desiredLegacy = effectiveLegacyHash()
    if (desiredLegacy !== state.legacyImportedHash) {
      nextState = { ...state, legacyImportedHash: desiredLegacy }
      await opts.saveState(nextState)
    }
    return gcAndReturn(nextState, {
      action: 'in-sync',
      state: nextState,
      conflicts: unresolvedConflicts(nextState.workingMeta),
      applied: false,
    })
  }

  // ---- 5b. 快进：单远端头、本地干净且本端头为其祖先（或无本地头）----
  if (
    remoteIds.length === 1 &&
    localClean &&
    (localHeadId === null || graph.isAncestor(localHeadId, remoteIds[0]!))
  ) {
    const remoteDoc = graph.get(remoteIds[0]!)!
    const vaultChanged = !sameVaultContent(remoteDoc.vault, vault)
    if (vaultChanged) await opts.applyVaultJson(JSON.stringify(remoteDoc.vault))
    if (mode === 'apply' && ownRefHead !== remoteDoc.id) {
      await opts.store.put(refKey(opts.deviceId), serializeRef(remoteDoc.id, now()))
    }
    const nextState = makeState(remoteDoc, {
      pendingPublish: false,
      legacyImportedHash: effectiveLegacyHash(),
    })
    await opts.saveState(nextState)
    return gcAndReturn(nextState, {
      action: 'downloaded',
      state: nextState,
      conflicts: unresolvedConflicts(nextState.workingMeta),
      applied: vaultChanged,
    })
  }

  // ---- 6. 合并：本地头与全部未包含远端头去重后按修订 id 升序逐项 fold ----
  const equalityDocs = new Map<string, RevisionDoc>()
  if (mode === 'apply') {
    if (state.headDoc) equalityDocs.set(state.headDoc.id, state.headDoc)
  } else if (!state.pendingPublish && state.headDoc) {
    equalityDocs.set(state.headDoc.id, state.headDoc)
  }
  for (const [id, doc] of refHeadDocs) equalityDocs.set(id, doc)

  const headIds = sortedUniqueStrings([
    ...(localHeadDoc ? [localHeadDoc.id] : []),
    ...remoteIds,
  ])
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

  // ---- 7a. 等价去重：结果与已发布已读头内容相同 → 不自造修订，指向 id 最小者 ----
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
    if (mode === 'apply' && ownRefHead !== adopted.id) {
      await opts.store.put(refKey(opts.deviceId), serializeRef(adopted.id, now()))
    }
    const nextState = makeState(adopted, {
      pendingPublish: false,
      legacyImportedHash: effectiveLegacyHash(),
    })
    await opts.saveState(nextState)
    return gcAndReturn(nextState, {
      action: 'merged',
      state: nextState,
      conflicts: unresolvedConflicts(nextState.workingMeta),
      applied: vaultChanged,
    })
  }

  // ---- 7b. 发布合并修订：先修订后 ref（apply），pull 仅本地 pending ----
  let parentIds: string[]
  if (mode === 'apply') {
    parentIds = headIds.filter((id) => id !== legacySyntheticDoc?.id)
  } else {
    const ids: string[] = []
    const localUnpublished =
      localHeadDoc !== null &&
      !equalityDocs.has(localHeadDoc.id) &&
      (localHeadDoc === pendingLocalDoc ||
        (state.pendingPublish && state.headDoc !== null && localHeadDoc.id === state.headDoc.id))
    if (localHeadDoc !== null) {
      if (localUnpublished) {
        for (const parent of localHeadDoc.parents) ids.push(parent)
      } else {
        ids.push(localHeadDoc.id)
      }
    }
    for (const id of remoteIds) {
      if (id !== legacySyntheticDoc?.id) ids.push(id)
    }
    parentIds = minimalParents(ids, graph)
  }
  const mergeDoc = docFromSnapshot({
    id: freshRevisionId(newId, (candidate) => graph.get(candidate) !== undefined),
    parents: parentIds,
    deviceId: opts.deviceId,
    generation: maxGeneration + 1,
    logicalTime: maxLogicalTime + 1,
    createdAt: now(),
    snapshot: mergedSnapshot,
  })
  if (mode === 'apply') {
    await ensureRevisionPublished(opts.store, mergeDoc, opts.password, profile)
    await opts.store.put(refKey(opts.deviceId), serializeRef(mergeDoc.id, mergeDoc.createdAt))
    const vaultChanged = !sameVaultContent(mergeDoc.vault, vault)
    if (vaultChanged) await opts.applyVaultJson(JSON.stringify(mergeDoc.vault))
    const nextState = makeState(mergeDoc, {
      pendingPublish: false,
      legacyImportedHash: effectiveLegacyHash(),
    })
    await opts.saveState(nextState)
    return gcAndReturn(nextState, {
      action: 'merged',
      state: nextState,
      conflicts: unresolvedConflicts(nextState.workingMeta),
      applied: vaultChanged,
      newRevisionId: mergeDoc.id,
    })
  }
  const vaultChanged = !sameVaultContent(mergeDoc.vault, vault)
  if (vaultChanged) await opts.applyVaultJson(JSON.stringify(mergeDoc.vault))
  const nextState = makeState(mergeDoc, {
    pendingPublish: true,
    legacyImportedHash: effectiveLegacyHash(),
  })
  await opts.saveState(nextState)
  return {
    action: 'merged',
    state: nextState,
    conflicts: unresolvedConflicts(nextState.workingMeta),
    applied: vaultChanged,
    newRevisionId: mergeDoc.id,
  }
}

// ---- 历史清理（GC，后台尽最大努力；任何失败仅告警，不影响已完成的同步结论）----

async function runGcSafe(
  opts: VersionedSyncSourceOpts,
  state: VersionedSyncState,
  historyWindow: number,
  knownDocs: ReadonlyMap<string, RevisionDoc>,
  refKeys: readonly string[],
  ownRefHead: string | null,
  refHeadDocs: ReadonlyMap<string, RevisionDoc>,
): Promise<void> {
  try {
    await runGarbageCollection(opts, state, historyWindow, knownDocs, refKeys, ownRefHead, refHeadDocs)
  } catch (err) {
    console.warn(`[versionedSync] 清理跳过：${(err as Error).message}`)
  }
}

async function runGarbageCollection(
  opts: VersionedSyncSourceOpts,
  state: VersionedSyncState,
  historyWindow: number,
  knownDocs: ReadonlyMap<string, RevisionDoc>,
  refKeys: readonly string[],
  ownRefHead: string | null,
  refHeadDocs: ReadonlyMap<string, RevisionDoc>,
): Promise<void> {
  if (state.localHead === null) return
  const store = opts.store
  const ownKey = refKey(opts.deviceId)

  // 1. list 滞后安全：本轮对账读到的 refs 列表须可见本端 ref（不可见/不可解析则跳过本轮清理，
  //    不额外再列一次 refs，避免并发屏障/请求计数干扰与重复读）；保留头为全部有效 ref 头 + 当前头。
  // 首次发布/列表滞后时本端 ref 尚不可见：静默跳过本轮（协议正常情形，不刷告警噪音）
  if (!refKeys.includes(ownKey) || ownRefHead === null) return
  const freshRefHeads = sortedUniqueStrings([...refHeadDocs.keys(), state.localHead])

  // 2. 列出修订；修订数 ≤ 窗口+1 时任何头可达修订必在窗口内（仅可能为不可达孤儿/分支），
  //    延迟到历史增长或小窗口时再清，避免稳态无谓的修订解密 GET。
  const listedKeys = [...new Set(await store.list(REV_PREFIX))].sort(compareString)
  const listedIds = new Map<string, string>()
  for (const key of listedKeys) {
    if (!key.startsWith(REV_PREFIX) || !key.endsWith('.rev')) continue
    const id = key.slice(REV_PREFIX.length, -'.rev'.length)
    try {
      revisionKey(id)
    } catch {
      continue
    }
    listedIds.set(id, key)
  }
  if (listedIds.size <= historyWindow + 1) return

  // 3. 构建清理用修订图：已读云上文档 + 列出修订（按需解码；损坏/口令错误跳过本轮清理）
  const gcGraph = new RevisionGraph()
  for (const doc of knownDocs.values()) gcGraph.add(doc)
  // 状态校验保证 localHead 非空时 headDoc 非空
  gcGraph.add(state.headDoc!)
  for (const [id, key] of listedIds) {
    if (gcGraph.get(id) !== undefined) continue
    const bytes = await store.get(key)
    if (bytes === null) continue
    try {
      const doc = await decodeRevisionDoc(bytes, opts.password, id)
      gcGraph.add(doc)
    } catch (err) {
      console.warn(`[versionedSync] 清理跳过：无法解析修订 ${id}：${(err as Error).message}`)
      return
    }
  }

  // 4. 选择窗口外不可达修订并删除（仅删本次列表可见 key；头/窗口内由选择器保证保留）
  const garbageSet = new Set(selectGarbageRevisions(gcGraph, freshRefHeads, historyWindow))
  for (const [id, key] of listedIds) {
    if (!garbageSet.has(id)) continue
    try {
      await store.delete(key)
    } catch (err) {
      const status = (err as { status?: unknown }).status
      if (status === 404) continue
      console.warn(`[versionedSync] 清理删除失败 ${id}：${(err as Error).message}`)
      return
    }
  }
}
