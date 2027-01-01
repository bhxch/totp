// packages/core/src/sync/versioned/engine.ts
// Task 7/8：版本化同步引擎（apply/pull 双模式：解码预检 / 本地提交 / 快进 / 合并 / 等价去重 /
// 落地 / 旧格式导入 / pending 发布 / 历史清理）
import { canonicalJson, sha256HexSync } from '../../cloud/canonical'
import { DEFAULT_KDF_PROFILE, type KdfProfile } from '../../crypto/kdfProfile'
import type { Vault } from '../../model'
import { validateVaultObject } from '../../storage/vaultStore'
import { RevisionGraph, synthesizeBaseSnapshot } from './dag'
import { refDeviceOf, REF_PREFIX, refKey, REV_PREFIX, revisionKey } from './keys'
import { withSyncLease } from './lease'
import { buildLocalDoc, docMeta, isDirty } from './localCommit'
import { DEFAULT_HISTORY_WINDOW } from './historyWindow'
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
  /** 旧单对象读取结果；baseSnapshot 仅在首次迁移（v2 尚无 headDoc）时由宿主提供旧
   *  SourceSyncState.baseSnapshot，用于本地非空场景的三方合并（缺省/无效降级两方合并）。 */
  load(): Promise<{ vaultJson: string; hash: string; baseSnapshot?: string | null } | null>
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
      /** pending：pull 模式仅本地生成待发布修订（无远端变化，零云写；apply 轮再上传），区别于旧路径
       *  真正已上传云端的 uploaded */
      action: 'in-sync' | 'uploaded' | 'downloaded' | 'merged' | 'pending'
      state: VersionedSyncState
      conflicts: ConflictRecord[]
      applied: boolean
      newRevisionId?: string
    }

const LEGACY_STAMP_DEVICE = 'legacy-import'

interface LoadedLegacy {
  vault: Vault
  hash: string
  snapshot: SyncSnapshot
  /** 旧状态 baseSnapshot 解析出的共同祖先快照；缺省/损坏/结构非法时为 null（降级两方合并） */
  base: SyncSnapshot | null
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

/** 本地 vault 内容指纹（忽略顶层 rev；用于判断待应用期间用户是否改过本地） */
function vaultContentHash(vault: Vault): string {
  return sha256HexSync(canonicalJson(stripVaultRev(vault)))
}

/** 将 pendingApplyDoc 晋升为 headDoc/localHead/workingMeta+pendingPublish=true 并清空待应用字段 */
function promotePendingApply(state: VersionedSyncState, doc: RevisionDoc): VersionedSyncState {
  return {
    ...state,
    localHead: doc.id,
    headDoc: doc,
    workingMeta: docMeta(doc),
    pendingPublish: true,
    legacyImportedHash: state.pendingApplyLegacyHash ?? state.legacyImportedHash,
    pendingApplyDoc: null,
    pendingApplyBaseHash: null,
    pendingApplyLegacyHash: null,
  }
}

/** 丢弃未应用的 pendingApplyDoc（期间用户已改本地/做冲突裁决：不覆盖本地，走正常同步重算） */
function clearPendingApply(state: VersionedSyncState): VersionedSyncState {
  if (state.pendingApplyDoc === null) return state
  return {
    ...state,
    pendingApplyDoc: null,
    pendingApplyBaseHash: null,
    pendingApplyLegacyHash: null,
  }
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
  opts: {
    pendingPublish: boolean
    legacyImportedHash: string | null
    gcUndecodableSeen?: string[]
  },
): VersionedSyncState {
  return {
    format: 1,
    localHead: doc.id,
    headDoc: doc,
    workingMeta: docMeta(doc),
    legacyImportedHash: opts.legacyImportedHash,
    pendingPublish: opts.pendingPublish,
    pendingApplyDoc: null,
    pendingApplyBaseHash: null,
    pendingApplyLegacyHash: null,
    gcUndecodableSeen: opts.gcUndecodableSeen ?? [],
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
 * 缺失时编码→PUT→回读校验。已存在但损坏/内容不一致直接拒绝覆盖；唯一例外是本端未发布的 pending
 * 修订（allowRepair=true，doc.id === 本端 pending 头）：半上传/损坏/错配的残留对象允许删除后重写。
 */
async function ensureRevisionPublished(
  store: SyncStore,
  doc: RevisionDoc,
  password: string,
  profile: KdfProfile,
  opts: { allowRepair?: boolean } = {},
): Promise<void> {
  const key = revisionKey(doc.id)
  const existing = await store.get(key)
  if (existing !== null) {
    let decoded: RevisionDoc | null = null
    try {
      decoded = await decodeRevisionDoc(existing, password, doc.id)
    } catch (err) {
      if (!opts.allowRepair) {
        throw new Error(`修订 ${doc.id} 已存在但无法解析，拒绝覆盖：${(err as Error).message}`)
      }
    }
    if (decoded !== null) {
      if (canonicalDocKey(decoded) === canonicalDocKey(doc)) return
      if (!opts.allowRepair) {
        throw new Error(`修订 ${doc.id} 已存在且内容不一致，拒绝覆盖`)
      }
    }
    await store.delete(key)
  }
  const bytes = await encodeRevisionDoc(doc, password, profile)
  await putRevisionVerified(store, key, bytes)
}

async function putOwnRefIfNeeded(
  store: SyncStore,
  deviceId: string,
  head: string,
  updatedAt: number,
): Promise<boolean> {
  const ownKey = refKey(deviceId)
  const ownBytes = await store.get(ownKey)
  const ownRef = ownBytes === null ? null : parseRef(ownBytes)
  if (ownRef !== null && ownRef.head === head) return false
  await store.put(ownKey, serializeRef(head, updatedAt))
  return true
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

/** 本地是否为空库：条目/标签为空且工作元数据无墓碑/冲突（仅 emptiness 才可直接采纳旧对象；
 *  带墓碑/冲突的本地空 vault 属于有同步意图的本地状态，须走两方合并而非纯采纳）。 */
function isEmptyLocal(vault: Vault, meta: SyncMetaState): boolean {
  const stripped = stripVaultRev(vault)
  return (
    stripped.entries.length === 0 &&
    stripped.tags.length === 0 &&
    meta.tombstones.length === 0 &&
    meta.conflicts.length === 0
  )
}

/** 解析旧 SourceSyncState.baseSnapshot 为三方合并共同祖先快照；缺省/非法 JSON/结构校验失败
 *  一律降级为 null（两方合并），不阻断迁移。 */
function parseLegacyBaseSnapshot(raw: string | null | undefined): SyncSnapshot | null {
  if (typeof raw !== 'string' || raw === '') return null
  try {
    const parsed: unknown = JSON.parse(raw)
    validateVaultObject(parsed)
    return snapshotFromVault(parsed, { logicalTime: 1, deviceId: LEGACY_STAMP_DEVICE })
  } catch {
    return null
  }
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
    base: parseLegacyBaseSnapshot(loaded.baseSnapshot),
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

/** 从 startId 沿父链做有界三色 DFS：祖先中存在环（含互指/自指）返回 true。 */
function headReachesCycle(graph: RevisionGraph, startId: string): boolean {
  if (graph.get(startId) === undefined) return false
  const state = new Map<string, 1 | 2>()
  const stack: Array<{ id: string; idx: number }> = [{ id: startId, idx: 0 }]
  state.set(startId, 1)
  while (stack.length > 0) {
    const top = stack[stack.length - 1]!
    const doc = graph.get(top.id)!
    if (top.idx >= doc.parents.length) {
      state.set(top.id, 2)
      stack.pop()
      continue
    }
    const parent = doc.parents[top.idx++]!
    if (graph.get(parent) === undefined) continue
    const st = state.get(parent) ?? 0
    if (st === 1) return true
    if (st === 0) {
      state.set(parent, 1)
      stack.push({ id: parent, idx: 0 })
    }
  }
  return false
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
  let vault = JSON.parse(await opts.loadVaultJson()) as Vault
  // pull 两步持久化恢复（早于脏判定/任何云端访问）：状态中若残留待应用文档 pendingApplyDoc，
  // 按当前本地 vault 三分判定，绝不覆盖期间产生的用户本地编辑或冲突裁决：
  //  - vault 已等于待应用文档内容 → 应用已完成，直接晋升 pending 头（不重放）
  //  - vault 仍等于保存时基线 hash → 尚未应用（失败/锁定/崩溃），重放 applyVaultJson 后晋升
  //  - 两者都不等 → 期间用户已改本地/做裁决，丢弃 pendingApplyDoc，走正常同步按最新本地重算
  let startupApplied = false
  if (state.pendingApplyDoc !== null) {
    const pendingDoc = state.pendingApplyDoc
    if (sameVaultContent(pendingDoc.vault, vault)) {
      state = promotePendingApply(state, pendingDoc)
      await opts.saveState(state)
    } else if (state.pendingApplyBaseHash === vaultContentHash(vault)) {
      await opts.applyVaultJson(JSON.stringify(pendingDoc.vault))
      startupApplied = true
      state = promotePendingApply(state, pendingDoc)
      await opts.saveState(state)
      // 以已应用文档内容为准（编排层 loadVaultJson 返回的是本轮开始时的 vault 快照，重读会拿到旧内容）
      vault = pendingDoc.vault
    } else {
      state = clearPendingApply(state)
      await opts.saveState(state)
    }
  }
  const dirty = isDirty(state.headDoc, state.workingMeta, vault)
  const pendingAtStart = state.pendingPublish && state.headDoc !== null
  // 本轮是否已显式写出本端 ref（新 ref 可能不在本轮预检 refs 列表中，GC 允许用其当前头清理）
  let ownRefWritten = false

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
        // M-02：首次迁移且旧 SourceSyncState.baseSnapshot 可用/有效时以共同祖先三方合并；
        // 缺省或损坏降级为两方合并（base=null）
        const merged = mergeState(loadedLegacy.base, localSnap, legacySnap).snapshot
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

  // ---- 1. 读 refs（忽略畸形 key/ref 与指向缺失修订的 ref；损坏修订/口令错误直接抛出）----
  // （旧格式读取/预校验已在本节之前完成；pending 补发布移到 refs/解码预检全部通过之后）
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
  const otherRefHeadIds = new Set<string>()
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
    if (deviceId !== opts.deviceId) otherRefHeadIds.add(head.id)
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

  // ---- 1c. 恶意/损坏图防护：祖先含环的 ref 头有界拒绝并忽略（不挂死、不写入本地图、不改云端；
  //          同一轮其他合法分支不受影响）。环 ref 头仅排除于合并输入，仍纳入 GC 保护（不删其修订）----
  const cyclicHeadIds = [...refHeadDocs.keys()].filter((id) => headReachesCycle(graph, id))
  const gcProtectedHeads = sortedUniqueStrings(cyclicHeadIds)
  if (cyclicHeadIds.length > 0) {
    console.warn(`[versionedSync] 忽略包含环的修订引用：${gcProtectedHeads.join(', ')}`)
    for (const id of gcProtectedHeads) {
      refHeadDocs.delete(id)
      otherRefHeadIds.delete(id)
      if (ownRefHead === id) ownRefHead = null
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

  /** 最终保存状态下应写入的 legacyImportedHash：成功的旧格式处理完成后记录新 hash。 */
  const effectiveLegacyHash = (): string | null =>
    legacyHashToRecord ?? state.legacyImportedHash

  // ---- 2c. 待发布 pending 文档补发布（仅 apply 模式；refs 与外部头/父链解码预检通过后，
  //          仍早于本地提交/合并）：先修订→回读→own ref→清 pending 保存状态 ----
  let pendingUploaded = false
  let pendingUploadedId: string | undefined
  if (mode === 'apply' && pendingAtStart) {
    const pendingDoc = state.headDoc!
    const previousOwnHead = ownRefHead
    // 本端未发布的 pending 头（doc.id === localHead 且 pendingPublish）允许修复半上传/损坏的同键残留对象
    await ensureRevisionPublished(opts.store, pendingDoc, opts.password, profile, { allowRepair: true })
    if (await putOwnRefIfNeeded(opts.store, opts.deviceId, pendingDoc.id, now())) {
      ownRefWritten = true
    }
    ownRefHead = pendingDoc.id
    // 本端 ref 前移后，旧 own ref 头不再是当前 ref 头（其他设备若仍指向则保留）
    if (previousOwnHead !== null && previousOwnHead !== pendingDoc.id && !otherRefHeadIds.has(previousOwnHead)) {
      refHeadDocs.delete(previousOwnHead)
    }
    state = {
      ...state,
      pendingPublish: false,
      legacyImportedHash: legacyHashSafeAtNextSave ?? state.legacyImportedHash,
    }
    await opts.saveState(state)
    pendingUploaded = true
    pendingUploadedId = pendingDoc.id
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
    ownRefWritten = true
    const vaultChanged = pendingVaultApply || !sameVaultContent(doc.vault, vault)
    if (vaultChanged) {
      await opts.applyVaultJson(JSON.stringify(doc.vault))
      localApplied = true
    }
    const nextState = makeState(doc, {
      pendingPublish: false,
      legacyImportedHash: legacyHashSafeAtNextSave ?? state.legacyImportedHash,
      gcUndecodableSeen: state.gcUndecodableSeen,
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
    result: Exclude<VersionedSyncResult, { action: 'busy' }>,
  ): Promise<VersionedSyncResult> => {
    if (mode === 'apply') {
      const finalState = await runGcSafe(
        opts,
        nextState,
        historyWindow,
        cloudDocs,
        refKeys,
        ownRefHead,
        ownRefWritten,
        otherRefHeadIds,
        gcProtectedHeads,
      )
      if (finalState !== nextState) return { ...result, state: finalState }
    }
    return result
  }

  // ---- 5a. 无未合并远端头 ----
  if (remoteIds.length === 0) {
    let nextState = state
    if (mode === 'pull' && pendingLocalDoc !== null) {
      const vaultChanged = pendingVaultApply || !sameVaultContent(pendingLocalDoc.vault, vault)
      // 两步持久化：先保存原 head/workingMeta + pendingApplyDoc（不推进 localHead/headDoc），再应用 vault，
      // 成功后晋升待应用文档为 pending 头。应用前崩溃/失败可用基线 hash 重放；应用后/用户改动后崩溃
      // 启动按 vault 内容判定晋升或丢弃重算，绝不覆盖本地编辑/冲突裁决。
      const transitionState: VersionedSyncState = {
        ...state,
        pendingApplyDoc: pendingLocalDoc,
        pendingApplyBaseHash: vaultContentHash(vault),
        pendingApplyLegacyHash: effectiveLegacyHash(),
      }
      await opts.saveState(transitionState)
      if (vaultChanged) await opts.applyVaultJson(JSON.stringify(pendingLocalDoc.vault))
      nextState = promotePendingApply(transitionState, pendingLocalDoc)
      await opts.saveState(nextState)
      return {
        action: 'pending',
        state: nextState,
        conflicts: unresolvedConflicts(nextState.workingMeta),
        applied: vaultChanged || startupApplied,
        newRevisionId: pendingLocalDoc.id,
      }
    }
    if (mode === 'apply' && localCommit) {
      return gcAndReturn(state, {
        action: 'uploaded',
        state,
        conflicts: unresolvedConflicts(state.workingMeta),
        applied: localApplied || startupApplied,
        newRevisionId: newRevisionId!,
      })
    }
    if (mode === 'apply' && pendingUploaded) {
      return gcAndReturn(state, {
        action: 'uploaded',
        state,
        conflicts: unresolvedConflicts(state.workingMeta),
        applied: startupApplied,
        newRevisionId: pendingUploadedId!,
      })
    }
    // pull 快进后首次 apply（或 own ref 缺失/滞后）：无远端变更时补写本端 ref；
    // 读取比对后再写，list 滞后/已同头时避免冗余 PUT。
    if (mode === 'apply' && state.headDoc !== null && ownRefHead !== state.headDoc.id) {
      if (await putOwnRefIfNeeded(opts.store, opts.deviceId, state.headDoc.id, now())) {
        ownRefWritten = true
      }
      ownRefHead = state.headDoc.id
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
      applied: startupApplied,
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
      ownRefHead = remoteDoc.id
      ownRefWritten = true
    }
    const nextState = makeState(remoteDoc, {
      pendingPublish: false,
      legacyImportedHash: effectiveLegacyHash(),
      gcUndecodableSeen: state.gcUndecodableSeen,
    })
    await opts.saveState(nextState)
    return gcAndReturn(nextState, {
      action: 'downloaded',
      state: nextState,
      conflicts: unresolvedConflicts(nextState.workingMeta),
      applied: vaultChanged || startupApplied,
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
      ownRefHead = adopted.id
      ownRefWritten = true
    }
    const nextState = makeState(adopted, {
      pendingPublish: false,
      legacyImportedHash: effectiveLegacyHash(),
      gcUndecodableSeen: state.gcUndecodableSeen,
    })
    await opts.saveState(nextState)
    return gcAndReturn(nextState, {
      action: 'merged',
      state: nextState,
      conflicts: unresolvedConflicts(nextState.workingMeta),
      applied: vaultChanged || startupApplied,
    })
  }

  // ---- 7b. 发布合并修订：先修订后 ref（apply），pull 仅本地 pending ----
  let parentIds: string[]
  if (mode === 'apply') {
    // 最小父集：本地头若已被远端头包含（为其祖先）则不作为冗余父列出（G-01/G-02/G-04）
    parentIds = minimalParents(headIds.filter((id) => id !== legacySyntheticDoc?.id), graph)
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
    ownRefHead = mergeDoc.id
    ownRefWritten = true
    const vaultChanged = !sameVaultContent(mergeDoc.vault, vault)
    if (vaultChanged) await opts.applyVaultJson(JSON.stringify(mergeDoc.vault))
    const nextState = makeState(mergeDoc, {
      pendingPublish: false,
      legacyImportedHash: effectiveLegacyHash(),
      gcUndecodableSeen: state.gcUndecodableSeen,
    })
    await opts.saveState(nextState)
    return gcAndReturn(nextState, {
      action: 'merged',
      state: nextState,
      conflicts: unresolvedConflicts(nextState.workingMeta),
      applied: vaultChanged || startupApplied,
      newRevisionId: mergeDoc.id,
    })
  }
  const vaultChanged = !sameVaultContent(mergeDoc.vault, vault)
  // pull 合并同样两步持久化（先保存原 head/workingMeta + pendingApplyDoc，再应用 vault，最后晋升 pending）
  const transitionState: VersionedSyncState = {
    ...state,
    pendingApplyDoc: mergeDoc,
    pendingApplyBaseHash: vaultContentHash(vault),
    pendingApplyLegacyHash: effectiveLegacyHash(),
  }
  await opts.saveState(transitionState)
  if (vaultChanged) await opts.applyVaultJson(JSON.stringify(mergeDoc.vault))
  const nextState = promotePendingApply(transitionState, mergeDoc)
  await opts.saveState(nextState)
  return {
    action: 'merged',
    state: nextState,
    conflicts: unresolvedConflicts(nextState.workingMeta),
    applied: vaultChanged || startupApplied,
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
  ownRefWritten: boolean,
  otherRefHeadIds: ReadonlySet<string>,
  protectedHeadIds: readonly string[],
): Promise<VersionedSyncState> {
  try {
    return await runGarbageCollection(
      opts,
      state,
      historyWindow,
      knownDocs,
      refKeys,
      ownRefHead,
      ownRefWritten,
      otherRefHeadIds,
      protectedHeadIds,
    )
  } catch (err) {
    console.warn(`[versionedSync] 清理跳过：${(err as Error).message}`)
    return state
  }
}

// 按 store 实例缓存 GC 已解码的可达修订文档：稳态复扫不再 GET/解密修订（P-04），
// 每次成功清理后按本轮保留集重建缓存，淘汰已删除/旧条目。
const gcDocCache = new WeakMap<SyncStore, Map<string, Map<string, RevisionDoc>>>()

function gcStoreCache(store: SyncStore): Map<string, Map<string, RevisionDoc>> {
  let perStore = gcDocCache.get(store)
  if (perStore === undefined) {
    perStore = new Map()
    gcDocCache.set(store, perStore)
  }
  return perStore
}

async function runGarbageCollection(
  opts: VersionedSyncSourceOpts,
  state: VersionedSyncState,
  historyWindow: number,
  knownDocs: ReadonlyMap<string, RevisionDoc>,
  refKeys: readonly string[],
  ownRefHead: string | null,
  ownRefWritten: boolean,
  otherRefHeadIds: ReadonlySet<string>,
  protectedHeadIds: readonly string[],
): Promise<VersionedSyncState> {
  if (state.localHead === null) return state
  const store = opts.store
  const ownKey = refKey(opts.deviceId)

  // 1. list 滞后安全：本轮对账读到的 refs 列表须可见本端 ref（不可见/不可解析则跳过本轮清理，
  //    不额外再列一次 refs，避免并发屏障/请求计数干扰与重复读）；保留头为全部有效 ref 头 + 当前头。
  // 首次发布/列表滞后且本轮未写本端 ref 时跳过本轮（协议正常情形）；本轮已写 ref 则当前头确定为 state.localHead
  const ownRefVisible = refKeys.includes(ownKey) && ownRefHead !== null
  if (!ownRefVisible && !ownRefWritten) return state
  // 当前 ref 头集合 = 其他设备有效 ref 头（预检解码）+ 本端最终头（本轮最新；新发布/补 ref 后已更新）
  // + 被拒绝合并的环 ref 头（M7：恶意/损坏环修订不作为合并输入，但也绝不能被清理当作垃圾删除）
  const freshRefHeads = sortedUniqueStrings([...otherRefHeadIds, state.localHead, ...protectedHeadIds])

  // 1b. 小历史快路径：当前所有 ref 头最大 generation ≤ 窗口时，任何可达修订深度必在窗口内，
  //     且任何不可达修订 generation ≥ 1 ≥ maxHeadGen - window 必受窗口保护 → 本轮无任何可清对象，
  //     直接返回（不 list revisions、不解码、稳态零修订 GET）。
  const headDocsAll: RevisionDoc[] = [state.headDoc!]
  for (const id of otherRefHeadIds) {
    // 其他设备有效 ref 头均已在预检中解码进入 knownDocs
    headDocsAll.push(knownDocs.get(id)!)
  }
  const maxHeadGeneration = Math.max(1, ...headDocsAll.map((doc) => doc.generation))
  if (maxHeadGeneration <= historyWindow) return state

  // 2. 列出修订；仅按可达性遍历需要的节点才 GET+解码（头不可达/窗口外的列出 key 直接判垃圾，
  //    不解码，因此坏孤儿不阻断清理；仅可达路径上解码失败时保守中止本轮清理）。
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

  // 3. 从全部当前 ref 头出发按窗口深度做多源 BFS，按需解码可达集（已知云上文档 + 缓存优先）
  const gcGraph = new RevisionGraph()
  for (const doc of knownDocs.values()) gcGraph.add(doc)
  // 状态校验保证 localHead 非空时 headDoc 非空
  gcGraph.add(state.headDoc!)
  const prevCache = gcDocCache.get(store)?.get(opts.sourceId)

  const ensureGcDoc = async (id: string): Promise<RevisionDoc | null> => {
    const known = gcGraph.get(id)
    if (known !== undefined) return known
    // 未入图的可达节点必来自列出集合（父节点发现时已校验 listedIds/图）
    const key = listedIds.get(id)!
    const cached = prevCache?.get(id)
    if (cached !== undefined) {
      gcGraph.add(cached)
      return cached
    }
    const bytes = await store.get(key)
    if (bytes === null) return null
    const doc = await decodeRevisionDoc(bytes, opts.password, id)
    gcGraph.add(doc)
    return doc
  }

  const kept = new Set<string>()
  let frontier: string[] = [...freshRefHeads]
  for (const head of freshRefHeads) kept.add(head)
  for (let depth = 0; depth < historyWindow && frontier.length > 0; depth++) {
    const next: string[] = []
    for (const id of frontier) {
      let doc: RevisionDoc | null
      try {
        doc = await ensureGcDoc(id)
      } catch (err) {
        console.warn(`[versionedSync] 清理跳过：可达修订 ${id} 读取或解析失败：${(err as Error).message}`)
        return state
      }
      if (doc === null) continue
      for (const parent of doc.parents) {
        if (kept.has(parent)) continue
        if (gcGraph.get(parent) === undefined && !listedIds.has(parent)) continue
        kept.add(parent)
        next.push(parent)
      }
    }
    frontier = next
  }

  // 4. 头不可达/窗口外列出 key 保守判垃圾：解码校验 generation——可解且 generation ≥
  //    maxHeadGeneration - window（与可达 BFS 深度 ≤ historyWindow 的保留代际一致；可能是其他设备刚
  //    上传、ref list 滞后的在途头/窗口边界修订）保留并缓存；仅旧 generation 的 unreferenced 修订删除。
  //    不可解孤儿分阶段处理：首次观察只登记到 state.gcUndecodableSeen（本轮不删，避免误删其他设备
  //    正在上传的半成品/瞬时损坏修订）；后续 GC 轮再次观察仍不可解才删除，既安全又不让坏孤儿永久
  //    阻塞清理。仅删本次列表可见 key。
  const minProtectedGeneration = maxHeadGeneration - historyWindow
  const protectedDocs = new Map<string, RevisionDoc>()
  const deletable: Array<[string, string]> = []
  const prevSeen = new Set(state.gcUndecodableSeen)
  const nextSeen = new Set<string>()
  const confirmedIds = new Set<string>()
  for (const [id, key] of listedIds) {
    if (kept.has(id)) continue
    let doc = gcGraph.get(id) ?? prevCache?.get(id)
    if (doc === undefined) {
      const bytes = await store.get(key)
      if (bytes === null) continue
      try {
        doc = await decodeRevisionDoc(bytes, opts.password, id)
        gcGraph.add(doc)
      } catch {
        if (prevSeen.has(id)) {
          deletable.push([id, key])
          confirmedIds.add(id)
        } else {
          nextSeen.add(id)
        }
        continue
      }
    }
    if (doc.generation >= minProtectedGeneration) {
      protectedDocs.set(id, doc)
    } else {
      deletable.push([id, key])
    }
  }
  // 删除前先持久化「本轮全部不可解码候选」（新增待确认 + 已确认待删）：清理掉已可解/消失的陈旧登记；
  // 已确认 id 在删除成功/404 前仍保留在 seen 中（删除失败不丢确认态，下轮无需重新两轮确认）。
  const undecodableSeen = sortedUniqueStrings([...nextSeen, ...confirmedIds])
  let effectiveState = state
  const sameSeen = (seen: readonly string[]): boolean =>
    seen.length === effectiveState.gcUndecodableSeen.length
    && seen.every((id, i) => id === effectiveState.gcUndecodableSeen[i])
  if (!sameSeen(undecodableSeen)) {
    effectiveState = { ...effectiveState, gcUndecodableSeen: undecodableSeen }
    await opts.saveState(effectiveState)
  }

  const deletedConfirmed = new Set<string>()
  let deleteFailed = false
  for (const [id, key] of deletable) {
    try {
      await store.delete(key)
      if (confirmedIds.has(id)) deletedConfirmed.add(id)
    } catch (err) {
      const status = (err as { status?: unknown }).status
      if (status === 404) {
        if (confirmedIds.has(id)) deletedConfirmed.add(id)
        continue
      }
      console.warn(`[versionedSync] 清理删除失败 ${id}：${(err as Error).message}`)
      deleteFailed = true
      break
    }
  }
  // 仅删除成功/404 的已确认 id 从 seen 移除；失败保留，避免丢确认态后需重新两轮
  if (deletedConfirmed.size > 0) {
    const finalSeen = undecodableSeen.filter((id) => !deletedConfirmed.has(id))
    if (!sameSeen(finalSeen)) {
      try {
        const updated = { ...effectiveState, gcUndecodableSeen: finalSeen }
        await opts.saveState(updated)
        effectiveState = updated
      } catch (err) {
        console.warn(`[versionedSync] 清理状态保存失败：${(err as Error).message}`)
      }
    }
  }
  if (deleteFailed) return effectiveState

  // 清理成功：重建缓存（可达保留集 + 窗口内受保护不可达文档），稳态后续轮零修订 GET
  const nextCache = new Map<string, RevisionDoc>()
  for (const id of kept) {
    const doc = gcGraph.get(id)
    if (doc !== undefined) nextCache.set(id, doc)
  }
  for (const [id, doc] of protectedDocs) nextCache.set(id, doc)
  gcStoreCache(store).set(opts.sourceId, nextCache)
  return effectiveState
}
