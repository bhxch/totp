// packages/core/test/versionedSync/helpers/invariants.ts
// Task 16：测试设计 §4 全局不变量检查器 INV-1..INV-12（L1/L3 共用；只基于可观测数据与日志，不绑定私有实现）。
import { expect } from 'vitest'
import type { OtpEntry, Tag, Vault } from '../../../src/model'
import { canonicalJson } from '../../../src/cloud/canonical'
import { validateVaultObject } from '../../../src/storage/vaultStore'
import { docMeta } from '../../../src/sync/versioned/localCommit'
import { mergeState } from '../../../src/sync/versioned/mergeState'
import { validateRevisionDoc } from '../../../src/sync/versioned/revisionDoc'
import { VERSIONED_SYNC_STATE_KEY } from '../../../src/sync/versioned/stateStore'
import { MemorySyncLease } from '../../../src/sync/versioned/lease'
import {
  canonicalMeta,
  compareStamp,
  makeConflictIdSync,
  normalizeSnapshot,
  stripVaultRev,
} from '../../../src/sync/versioned/stamps'
import type {
  ConflictRecord,
  RevisionDoc,
  SyncLease,
  SyncMetaState,
  Tombstone,
  VersionedSyncState,
} from '../../../src/sync/versioned/types'
import type { SyncPeer } from './syncFixture'
import type { MockWebdav, RequestLogEntry } from './mockWebdav'
import { loadRevisionGraph } from './revisionGraph'
import { expectNoViolations, expectRevisionImmutable } from './webdavAssertions'

// ---- 意图账本（防丢改动 oracle）----

export type LedgerOpKind =
  | 'entry-fields'
  | 'entry-tagIds'
  | 'entry-matchRules'
  | 'entry-delete'
  | 'entry-recreate'
  | 'tag-name'
  | 'tag-create'
  | 'tag-delete'
  | 'tag-recreate'
  | 'resolve-conflict'

export interface IntentLedgerOp {
  opId: string
  /** 全局操作序号（升序；仅用于因果解释与诊断） */
  seq: number
  /** 发起操作的对端名（SyncPeer.name） */
  peer: string
  kind: LedgerOpKind
  targetKind: 'entry' | 'tag'
  targetId: string
  /** 写入的字段值（字段名 → 值）；delete/resolve 无 */
  fields?: Record<string, unknown>
  /** tagIds 集合操作显式新增的元素（不丢改动检查） */
  addedTagIds?: string[]
  /** 字段粒度显式覆盖/删除豁免 token（驱动按“用户已观察到等值字段/元素”记录因果）：
   *  - `${opId}#field:${field}`：该先前 op 的该字段被后续写/删除显式覆盖或删除；
   *  - `${opId}#tagIds:${element}`：该先前 op 新增的 tagIds 元素被显式移除/删除；
   *  - `${opId}`：整条操作被豁免（仅用于观察到删除后又显式重建——先前删除 op 整体失效）。 */
  supersedes?: string[]
  conflictId?: string
  pick?: 0 | 1
  /** 纯本地取消（删除从未同步过的本地新增实体，不产生云端墓碑）；不要求墓碑存在 */
  localCancel?: boolean
}

export type IntentLedger = readonly IntentLedgerOp[]

// ---- 选项 ----

export interface InvariantRoutingOptions {
  /** 请求日志 path 允许前缀（缺省 [root]；root 为空表示不限制） */
  allowedPathPrefixes?: string[]
  /** 请求日志禁止前缀（如其它源/旧路径命名空间） */
  forbiddenPathPrefixes?: string[]
  /** syncRoot 下对象 key 允许前缀（缺省 [root/refs/, root/revisions/]） */
  allowedObjectPrefixes?: string[]
  /** 旧单对象路径（位于 syncRoot 之外）；提供时断言其字节未被 v2 改写/删除 */
  legacyObjectPath?: string
  legacyObjectBytes?: Uint8Array
}

export interface InvariantOptions {
  instances: readonly SyncPeer[]
  server: MockWebdav
  ledger?: IntentLedger | { ops: IntentLedger }
  /** 上次检查时的 ref 快照（deviceId → head|null）；用于断言 ref 不倒退/不回指缺失 */
  refsBefore?: ReadonlyMap<string, string | null> | Readonly<Record<string, string | null>>
  /** 已观察到的 ref 快照日志切片起点（可选，仅诊断用） */
  logMark?: number
  password?: string
  root?: string
  /** 缺省 true：断言所有实例规范化 vault/meta/headDoc 收敛一致 */
  expectConverged?: boolean
  /** 缺省 false；true 时对每个实例再同步一轮并断言 INV-4 零写/零修订 GET */
  verifyZeroWrite?: boolean
  /** 明文哨兵（INV-6：云端对象与密封本地状态不得出现其明文或 base64） */
  sentinels?: readonly string[]
  /** 修订/ref head id 须为 UUID 形态（随机 id 格式校验） */
  requireUuidRevisionIds?: boolean
  /** 本地状态 key 须为密封形态（无明文哨兵/无 localHead/headDoc 字段） */
  requireSealedLocalState?: boolean
  /** 允许云端存在损坏修订/坏 ref（F-08/F-12/F-13 等故障注入场景） */
  allowGraphErrors?: boolean
  allowInvalidRefs?: boolean
  allowMissingRefHeads?: boolean
  /** 允许父指针指向已清理截断的边界（配合 historyWindow） */
  allowMissingParents?: boolean
  /** 允许未被任何 ref 引用的孤儿修订（崩溃/失败注入后的不可变孤修订） */
  allowOrphanRevisions?: boolean
  allowViolations?: boolean
  /** 历史窗口（用于缺失父边界的可达深度判定；缺省 64） */
  historyWindow?: number
  /** apply 模式缺省 true：本端 ref 头须与 localHead 一致（pull/pending 场景可关闭） */
  assertOwnRefAtHead?: boolean
  /** 额外/显式租约探针（缺省对 MemorySyncLease 实例探测 sourceId 键） */
  leases?: readonly { lease: SyncLease; key: string }[]
  /** 被拒绝/跳过（busy）上下文客户端标记：这些 client 不得产生任何云请求（INV-11） */
  rejectedClients?: readonly string[]
  routing?: InvariantRoutingOptions
  /** 缺省 true：对 headDoc/工作快照运行 mergeState 幂等/对称/不改入参检查（INV-9） */
  checkMergeAlgebra?: boolean
}

interface PeerView {
  peer: SyncPeer
  vault: Vault
  state: VersionedSyncState
  vaultCanon: string
  metaCanon: string
  headKey: string | null
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function failInvariant(message: string): never {
  throw new Error(message)
}

function normVal(v: unknown): unknown {
  return v === undefined ? null : v
}

function normCanon(v: unknown): string {
  return canonicalJson(normVal(v))
}

function sameValue(a: unknown, b: unknown): boolean {
  return normCanon(a) === normCanon(b)
}

function compareString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function trimTrailingSlashes(p: string): string {
  return p.replace(/\/+$/, '')
}

function pathUnder(path: string, prefix: string): boolean {
  const p = path.replace(/^\/+/, '')
  const base = prefix.replace(/^\/+/, '').replace(/\/+$/, '')
  if (base === '') return true
  return p === base || p.startsWith(`${base}/`)
}

function isSafeId(x: unknown): x is string {
  if (typeof x !== 'string' || x.length === 0 || x.length > 256) return false
  if (x.includes('/') || x.includes('\\') || x.includes('..') || x.includes('%')) return false
  for (let i = 0; i < x.length; i++) {
    const code = x.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}

function keysUnderRoot(server: MockWebdav, root: string): string[] {
  const prefix = root === '' ? '' : `${root}/`
  return server.listKeys(prefix, { includeHidden: true })
}

function objectPrefixKeys(root: string): { refs: string; revisions: string } {
  const base = root === '' ? '' : `${root}/`
  return { refs: `${base}refs/`, revisions: `${base}revisions/` }
}

function conflictContentKey(c: ConflictRecord): string {
  return canonicalJson({
    id: c.id,
    kind: c.kind,
    targetId: c.targetId,
    field: c.field,
    base: c.base,
    sides: c.sides,
    winner: c.winner,
  })
}

function containsValueDeep(value: unknown, targetCanon: string): boolean {
  if (normCanon(value) === targetCanon) return true
  if (Array.isArray(value)) return value.some((v) => containsValueDeep(v, targetCanon))
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some((v) => containsValueDeep(v, targetCanon))
  }
  return false
}

function collectJsonStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const v of value) collectJsonStrings(v, out)
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out.push(k)
      collectJsonStrings(v, out)
    }
  }
}

function sentinelForms(sentinel: string): string[] {
  const forms = new Set<string>([sentinel])
  try {
    const b64 = Buffer.from(sentinel, 'utf8').toString('base64')
    forms.add(b64)
    forms.add(b64.replace(/=+$/, ''))
    forms.add(Buffer.from(sentinel, 'utf8').toString('base64url'))
  } catch {
    // ignore
  }
  return [...forms].filter((f) => f.length >= 4)
}

function rawString(vault: Vault): string {
  return canonicalJson(stripVaultRev(vault))
}

function headDocContentKey(doc: RevisionDoc): string {
  return `${canonicalJson(stripVaultRev(doc.vault))}\u0000${canonicalMeta(docMeta(doc))}`
}

/** 从 startId 沿父链遍历现有节点：若可达祖先链上存在缺失父节点（历史清理截断边界）返回 true。 */
function hasTruncatedAncestry(startId: string, nodes: ReadonlyMap<string, RevisionDoc>): boolean {
  if (!nodes.has(startId)) return false
  const visited = new Set<string>()
  const stack: string[] = [startId]
  while (stack.length > 0) {
    const id = stack.pop()!
    if (visited.has(id)) continue
    visited.add(id)
    const doc = nodes.get(id)!
    for (const parent of doc.parents) {
      if (!nodes.has(parent)) return true
      if (!visited.has(parent)) stack.push(parent)
    }
  }
  return false
}

/** 把 refsBefore 归一化为 Map（支持 Map 或普通对象） */
function refsBeforeMap(input: InvariantOptions['refsBefore']): Map<string, string | null> {
  const out = new Map<string, string | null>()
  if (input === undefined) return out
  if (input instanceof Map) {
    for (const [k, v] of input) out.set(k, v)
    return out
  }
  for (const [k, v] of Object.entries(input)) out.set(k, v)
  return out
}

/**
 * 校验测试设计 §4 全部全局不变量 INV-1..INV-12（按可用数据启用对应检查）。
 * 失败通过 vitest expect 抛出并带 INV 编号与上下文；调用方无需再补充同类断言。
 */
export async function assertAllInvariants(opts: InvariantOptions): Promise<void> {
  const peers = opts.instances
  expect(peers.length, 'INV: 至少需要一个实例').toBeGreaterThan(0)
  const server = opts.server
  const root = trimTrailingSlashes(opts.root ?? peers[0]!.root)
  const password = opts.password ?? peers[0]!.password
  const historyWindow = opts.historyWindow ?? 64
  const expectConverged = opts.expectConverged !== false

  // ---- 收集实例视图（INV-7：本地 vault/状态可读且结构合法，不半写入损坏）----
  const views: PeerView[] = []
  for (const peer of peers) {
    let vault: Vault
    try {
      vault = await peer.readVault()
    } catch (err) {
      failInvariant(`INV-7 实例 ${peer.name} 本地 vault 无法解析：${(err as Error).message}`)
    }
    try {
      validateVaultObject(vault)
    } catch (err) {
      failInvariant(`INV-7 实例 ${peer.name} 本地 vault 结构损坏：${(err as Error).message}`)
    }
    const state = await peer.readState()
    expect(state.format, `INV-7 ${peer.name} 状态 format`).toBe(1)
    expect(state.localHead, `INV-7 ${peer.name} localHead 与 headDoc 不一致`).toBe(
      state.headDoc ? state.headDoc.id : null,
    )
    if (state.headDoc !== null) {
      try {
        validateRevisionDoc(state.headDoc, state.localHead ?? undefined)
      } catch (err) {
        failInvariant(`INV-7 ${peer.name} headDoc 非法：${(err as Error).message}`)
      }
    }
    views.push({
      peer,
      vault,
      state,
      vaultCanon: rawString(vault),
      metaCanon: canonicalMeta(state.workingMeta),
      headKey: state.headDoc ? headDocContentKey(state.headDoc) : null,
    })
  }

  // ---- INV-7：apply 稳定态不得残留 pendingPublish ----
  if (expectConverged) {
    for (const v of views) {
      expect(v.state.pendingPublish, `INV-7 ${v.peer.name} 稳定态残留 pendingPublish`).toBe(false)
    }
  }

  // ---- INV-3：确定性收敛（vault/meta/conflicts/headDoc 快照一致，headDoc 与工作区对齐）----
  if (expectConverged) {
    const base = views[0]!
    for (const v of views) {
      expect(v.vaultCanon, `INV-3 ${v.peer.name} vault 与 ${base.peer.name} 不一致`).toBe(base.vaultCanon)
      expect(v.metaCanon, `INV-3 ${v.peer.name} meta（墓碑/stamps/conflicts）与 ${base.peer.name} 不一致`).toBe(base.metaCanon)
      expect(v.headKey, `INV-3 ${v.peer.name} headDoc 快照与 ${base.peer.name} 不一致`).toBe(base.headKey)
      // 工作区与 headDoc 对齐（无回声/未落地）：仅 headDoc 存在时
      if (v.state.headDoc !== null) {
        expect(
          canonicalJson(stripVaultRev(v.state.headDoc.vault)),
          `INV-3 ${v.peer.name} 工作区 vault 与 headDoc 不一致`,
        ).toBe(v.vaultCanon)
        expect(
          canonicalMeta(docMeta(v.state.headDoc)),
          `INV-3 ${v.peer.name} workingMeta 与 headDoc 不一致`,
        ).toBe(v.metaCanon)
      }
    }
  }

  // ---- 云端对象扫描：INV-6（加密/无明文/ref 形状/本地密封）与 INV-12（命名空间）----
  const allKeys = keysUnderRoot(server, root)
  const { refs: refsPrefix, revisions: revisionsPrefix } = objectPrefixKeys(root)
  const allowedObjPrefixes =
    opts.routing?.allowedObjectPrefixes ??
    (root === '' && opts.routing === undefined ? undefined : [refsPrefix, revisionsPrefix])
  for (const key of allKeys) {
    if (allowedObjPrefixes !== undefined) {
      expect(
        allowedObjPrefixes.some((p) => pathUnder(key, p)),
        `INV-12 同步根下出现命名空间外对象：${key}`,
      ).toBe(true)
    }
  }
  const sentinels = (opts.sentinels ?? []).filter((s) => s.length > 0)
  const sentinelEntries = sentinels.map((s) => ({ sentinel: s, forms: sentinelForms(s) }))
  for (const key of allKeys) {
    const bytes = server.readObject(key)
    if (bytes === null) continue
    const text = new TextDecoder().decode(bytes)
    if (sentinelEntries.length > 0) {
      for (const { sentinel, forms } of sentinelEntries) {
        for (const form of forms) {
          expect(text.includes(form), `INV-6 云端对象 ${key} 含明文哨兵或其编码：${sentinel}`).toBe(false)
        }
      }
    }
    if (pathUnder(key, refsPrefix) && key.endsWith('.json')) {
      // INV-6：refs/*.json 仅含 {format, head, updatedAt} 与安全随机 id
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        failInvariant(`INV-6 ref ${key} 不是合法 JSON`)
      }
      expect(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed), `INV-6 ref ${key} 形状`).toBe(true)
      const rec = parsed as Record<string, unknown>
      expect(Object.keys(rec).sort(), `INV-6 ref ${key} 仅允许 format/head/updatedAt`).toEqual([
        'format',
        'head',
        'updatedAt',
      ])
      expect(rec.format, `INV-6 ref ${key} format`).toBe(1)
      expect(isSafeId(rec.head), `INV-6 ref ${key} head 非法`).toBe(true)
      if (opts.requireUuidRevisionIds) {
        expect(UUID_RE.test(rec.head as string), `INV-6 ref ${key} head 非随机 UUID：${String(rec.head)}`).toBe(true)
      }
      expect(
        typeof rec.updatedAt === 'number' && Number.isInteger(rec.updatedAt) && rec.updatedAt >= 0,
        `INV-6 ref ${key} updatedAt 须为非负整数`,
      ).toBe(true)
      const rel = key.slice(refsPrefix.length)
      const deviceId = rel.slice(0, -'.json'.length)
      expect(isSafeId(deviceId), `INV-6 ref 文件名 deviceId 非法：${key}`).toBe(true)
    } else if (pathUnder(key, revisionsPrefix) && key.endsWith('.rev')) {
      // INV-6：revisions/* 必须是信封密文而非明文 JSON
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        if (opts.allowGraphErrors) continue
        failInvariant(`INV-6 修订 ${key} 不是合法信封 JSON`)
      }
      if (opts.allowGraphErrors && (parsed === null || typeof parsed !== 'object')) continue
      const rec = parsed as Record<string, unknown>
      expect(rec.v, `INV-6 修订 ${key} 信封 v`).toBe(2)
      expect(rec.aead, `INV-6 修订 ${key} 信封 aead`).toBe('aes-256-gcm')
      expect(rec.kdf !== null && typeof rec.kdf === 'object', `INV-6 修订 ${key} 信封缺 kdf`).toBe(true)
      expect(typeof rec.ciphertext, `INV-6 修订 ${key} 信封缺 ciphertext`).toBe('string')
      expect('vault' in rec || 'entries' in rec || 'tombstones' in rec, `INV-6 修订 ${key} 疑似明文 JSON`).toBe(false)
      // 递归检查信封 JSON 字符串值，防 JSON 转义绕过明文哨兵扫描
      if (sentinelEntries.length > 0) {
        const strings: string[] = []
        collectJsonStrings(parsed, strings)
        for (const { sentinel, forms } of sentinelEntries) {
          for (const s of strings) {
            for (const form of forms) {
              expect(s.includes(form), `INV-6 修订 ${key} 明文哨兵（JSON 解码后）：${sentinel}`).toBe(false)
            }
          }
        }
      }
    }
  }
  if (opts.requireSealedLocalState) {
    for (const peer of peers) {
      const raw = await peer.storage.get(VERSIONED_SYNC_STATE_KEY)
      if (raw === null) continue
      for (const { sentinel, forms } of sentinelEntries) {
        for (const form of forms) {
          expect(raw.includes(form), `INV-6 ${peer.name} 本地状态未密封：含哨兵 ${sentinel}`).toBe(false)
        }
      }
      expect(raw.includes('"localHead"'), `INV-6 ${peer.name} 本地状态疑似明文（含 localHead）`).toBe(false)
      expect(raw.includes('"headDoc"'), `INV-6 ${peer.name} 本地状态疑似明文（含 headDoc）`).toBe(false)
    }
  }

  // ---- INV-12：路由与命名空间隔离（请求日志路径约束 / 旧单对象不被 v2 改写）----
  const log: RequestLogEntry[] = opts.logMark === undefined ? server.log : server.since(opts.logMark)
  const routing = opts.routing
  const logAllowed = routing?.allowedPathPrefixes ?? (root === '' ? undefined : [root])
  const forbidden = routing?.forbiddenPathPrefixes ?? []
  for (const e of log) {
    if (logAllowed !== undefined) {
      expect(
        logAllowed.some((p) => pathUnder(e.path, p)),
        `INV-12 请求路径越出允许命名空间：${e.method} ${e.path}`,
      ).toBe(true)
    }
    for (const p of forbidden) {
      expect(pathUnder(e.path, p), `INV-12 请求落入禁止命名空间 ${p}：${e.method} ${e.path}`).toBe(false)
    }
    if (routing?.legacyObjectPath !== undefined) {
      const legacy = routing.legacyObjectPath.replace(/^\/+/, '')
      if ((e.method === 'PUT' || e.method === 'DELETE') && e.path === legacy) {
        failInvariant(`INV-12 v2 同步不得改写旧单对象：${e.method} ${e.path}`)
      }
    }
  }
  if (routing?.legacyObjectPath !== undefined && routing.legacyObjectBytes !== undefined) {
    const current = server.readObject(routing.legacyObjectPath.replace(/^\/+/, ''))
    expect(current !== null, 'INV-12 旧单对象被删除').toBe(true)
    expect(
      current !== null && Buffer.compare(Buffer.from(current), Buffer.from(routing.legacyObjectBytes)) === 0,
      'INV-12 旧单对象字节被改写',
    ).toBe(true)
  }

  // ---- 修订图：INV-5 / INV-10（引用完整、修订不可变、DAG 合法）----
  const graph = await loadRevisionGraph({ server, root, password, strict: false })
  if (!opts.allowGraphErrors) {
    expect(graph.errors, `INV-5/INV-10 云端修订解码失败：${graph.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`).toEqual([])
  }
  if (!opts.allowInvalidRefs) {
    expect(graph.invalidRefs, 'INV-5 云端存在畸形 ref').toEqual([])
  }
  const nodes = graph.nodes
  for (const doc of nodes.values()) {
    expect(isSafeId(doc.id), `INV-10 修订 id 非法：${doc.id}`).toBe(true)
    if (opts.requireUuidRevisionIds) {
      expect(UUID_RE.test(doc.id), `INV-6 修订 id 非随机 UUID：${doc.id}`).toBe(true)
    }
  }
  // 无环（迭代三色 DFS，有界）
  {
    const state = new Map<string, 0 | 1 | 2>()
    const hasCycle = (start: string): boolean => {
      const stack: Array<{ id: string; idx: number }> = [{ id: start, idx: 0 }]
      state.set(start, 1)
      while (stack.length > 0) {
        const top = stack[stack.length - 1]!
        const doc = nodes.get(top.id)
        if (doc === undefined) {
          stack.pop()
          continue
        }
        if (top.idx >= doc.parents.length) {
          state.set(top.id, 2)
          stack.pop()
          continue
        }
        const parent = doc.parents[top.idx++]!
        if (!nodes.has(parent)) continue
        const st = state.get(parent) ?? 0
        if (st === 1) return true
        if (st === 0) {
          state.set(parent, 1)
          stack.push({ id: parent, idx: 0 })
        }
      }
      return false
    }
    for (const id of nodes.keys()) {
      if ((state.get(id) ?? 0) === 0 && hasCycle(id)) {
        failInvariant(`INV-10 修订图存在环（节点 ${id}）`)
      }
    }
  }
  // ref 头存在性 + 安全形状
  const refHeads = new Set<string>()
  for (const [deviceId, ref] of graph.refs) {
    expect(isSafeId(deviceId), `INV-5 ref deviceId 非法：${deviceId}`).toBe(true)
    expect(isSafeId(ref.head), `INV-5 ref head 非法：${deviceId} -> ${ref.head}`).toBe(true)
    expect(ref.updatedAt, `INV-5 ref updatedAt 非负整数：${deviceId}`).toBe(
      Math.trunc(ref.updatedAt),
    )
    expect(ref.updatedAt, `INV-5 ref updatedAt 非负：${deviceId}`).toBeGreaterThanOrEqual(0)
    refHeads.add(ref.head)
    if (!opts.allowMissingRefHeads) {
      expect(nodes.has(ref.head), `INV-7 ref→missing：${deviceId} 指向不存在的修订 ${ref.head}`).toBe(true)
    }
  }
  // refsBefore：ref 不倒退（允许等价合并去重指向内容等价头）
  const before = refsBeforeMap(opts.refsBefore)
  for (const [deviceId, prev] of before) {
    if (prev === null) continue
    const cur = graph.refs.get(deviceId)
    expect(cur !== undefined, `INV-5 ref 消失：${deviceId}`).toBe(true)
    if (cur === undefined || cur.head === prev) continue
    const prevDoc = nodes.get(prev)
    const curDoc = nodes.get(cur.head)
    const forward = prevDoc !== undefined && curDoc !== undefined && graph.isAncestor(prev, cur.head)
    const equivalent =
      prevDoc !== undefined && curDoc !== undefined && headDocContentKey(prevDoc) === headDocContentKey(curDoc)
    // GC 截断后旧头/中间祖先可能已被清理：旧头已被删（prevDoc 缺失）时，仅当当前头祖先链存在
    // 清理截断边界（可达祖先链有缺失父）才视为合法前进；旧头仍在但中间父链截断时，不得回退到更老祖先。
    let truncatedForward = false
    if (!forward && !equivalent && curDoc !== undefined) {
      if (prevDoc === undefined) {
        truncatedForward = hasTruncatedAncestry(cur.head, nodes)
      } else {
        truncatedForward = hasTruncatedAncestry(cur.head, nodes) && !graph.isAncestor(cur.head, prev)
      }
    }
    expect(
      forward || equivalent || truncatedForward,
      `INV-5 ref 回退/分支漂移：${deviceId} ${prev} -> ${cur.head}（既非后代、非内容等价，也无合法截断边界）`,
    ).toBe(true)
  }
  // 本端 ref 头对齐 localHead（apply 稳定态）
  if (opts.assertOwnRefAtHead !== false) {
    for (const v of views) {
      if (v.state.localHead === null) continue
      const ownRef = graph.refs.get(v.peer.deviceId)
      expect(
        ownRef !== undefined && ownRef.head === v.state.localHead,
        `INV-5 ${v.peer.name} 本端 ref 头未对齐 localHead：${ownRef?.head ?? '缺失'} vs ${v.state.localHead}`,
      ).toBe(true)
    }
  }
  // 缺失父边界：仅允许位于可达窗口 depth ≥ historyWindow 的节点（其父已被清理截断）
  {
    const depth = new Map<string, number>()
    let frontier = [...refHeads].filter((id) => nodes.has(id))
    for (const id of frontier) depth.set(id, 0)
    for (let d = 0; d < historyWindow && frontier.length > 0; d++) {
      const next: string[] = []
      for (const id of frontier) {
        const doc = nodes.get(id)!
        for (const parent of doc.parents) {
          if (!nodes.has(parent) || depth.has(parent)) continue
          depth.set(parent, d + 1)
          next.push(parent)
        }
      }
      frontier = next
    }
    for (const doc of nodes.values()) {
      // 父指针去重升序、非自指（validateRevisionDoc 已保证，这里对绕过编码的注入也断言）
      for (let i = 0; i < doc.parents.length; i++) {
        const p = doc.parents[i]!
        expect(p, `INV-5 修订 ${doc.id} parents 含自身`).not.toBe(doc.id)
        if (i > 0) expect(doc.parents[i - 1]! < p, `INV-5 修订 ${doc.id} parents 未去重升序`).toBe(true)
      }
      const presentParents: RevisionDoc[] = []
      let hasMissing = false
      for (const p of doc.parents) {
        const pd = nodes.get(p)
        if (pd !== undefined) presentParents.push(pd)
        else hasMissing = true
      }
      if (hasMissing && !opts.allowMissingParents) {
        failInvariant(`INV-5/INV-10 修订 ${doc.id} 的父修订缺失且未允许截断`)
      }
      if (hasMissing) {
        const d = depth.get(doc.id)
        if (d !== undefined) {
          expect(
            d >= historyWindow,
            `INV-5 修订 ${doc.id}（可达深度 ${d} < 窗口 ${historyWindow}）不得缺失父修订`,
          ).toBe(true)
        }
      }
      // INV-10：generation / logicalTime 代数与单调
      if (doc.parents.length === 0) {
        expect(doc.generation, `INV-10 根修订 ${doc.id} generation 须为 1`).toBe(1)
        expect(doc.logicalTime, `INV-10 根修订 ${doc.id} logicalTime 须 ≥1`).toBeGreaterThanOrEqual(1)
      } else {
        for (const pd of presentParents) {
          expect(doc.generation, `INV-10 修订 ${doc.id} generation 未大于父 ${pd.id}`).toBeGreaterThan(pd.generation)
          expect(doc.logicalTime, `INV-10 修订 ${doc.id} logicalTime 未大于父 ${pd.id}`).toBeGreaterThan(pd.logicalTime)
        }
        if (!hasMissing) {
          expect(doc.generation, `INV-10 修订 ${doc.id} generation ≠ max(parent)+1`).toBe(
            Math.max(...presentParents.map((p) => p.generation)) + 1,
          )
          expect(doc.logicalTime, `INV-10 修订 ${doc.id} logicalTime ≠ max(parent)+1`).toBe(
            Math.max(...presentParents.map((p) => p.logicalTime)) + 1,
          )
        }
      }
    }
  }
  if (opts.allowOrphanRevisions === false) {
    expect(graph.orphans.map((o) => o.id), 'INV-5 出现孤儿修订').toEqual([])
  }
  // 修订不可变（每 key 最多一次 PUT 且字节不变）+ 无 mock 违规
  expectRevisionImmutable(server.log)
  if (!opts.allowViolations) expectNoViolations(server)
  // ref 写入归属：refs/<dev>.json 只由该 dev 的实例（同 username 凭据）写
  const deviceOwners = new Map<string, string>()
  for (const peer of peers) {
    const username = peer.cred.username
    if (typeof username === 'string') deviceOwners.set(peer.deviceId, username)
  }
  for (const e of server.log) {
    if (e.method !== 'PUT' && e.method !== 'DELETE') continue
    if (!pathUnder(e.path, refsPrefix)) continue
    const rel = e.path.slice(refsPrefix.length)
    if (rel.includes('/') || !rel.endsWith('.json')) continue
    const dev = rel.slice(0, -'.json'.length)
    const owner = deviceOwners.get(dev)
    if (owner !== undefined) {
      expect(e.client, `INV-5 refs/${dev}.json 被非属主客户端写入：${e.method} ${e.path}`).toBe(owner)
    }
  }
  // 同路径并发写互斥（INV-11：同设备 ref 不被并发 PUT；不可变对象不同字节覆写在此前已拦）
  {
    const writesByPath = new Map<string, RequestLogEntry[]>()
    for (const e of server.log) {
      if (e.method !== 'PUT' && e.method !== 'DELETE' && e.method !== 'MKCOL') continue
      const list = writesByPath.get(e.path) ?? []
      list.push(e)
      writesByPath.set(e.path, list)
    }
    for (const [path, list] of writesByPath) {
      const sorted = list.slice().sort((a, b) => a.startedAt - b.startedAt)
      for (let i = 1; i < sorted.length; i++) {
        const prev = sorted[i - 1]!
        const cur = sorted[i]!
        expect(
          cur.startedAt < prev.endedAt,
          `INV-11 同路径并发写重叠：${path}（seq ${prev.seq} 与 ${cur.seq}）`,
        ).toBe(false)
      }
    }
  }

  // ---- INV-8：冲突记录规范（id 对称、sides 有序、resolved OR/上限、无重复）----
  for (const v of views) {
    const conflicts = v.state.workingMeta.conflicts
    const ids = new Set<string>()
    let resolvedCount = 0
    for (let i = 0; i < conflicts.length; i++) {
      const c = conflicts[i]!
      expect(ids.has(c.id), `INV-8 冲突 id 重复：${c.id}`).toBe(false)
      ids.add(c.id)
      expect(c.kind === 'entry' || c.kind === 'tag', `INV-8 冲突 kind 非法：${c.id}`).toBe(true)
      expect(c.targetId.length > 0 && c.field.length > 0, `INV-8 冲突 target/field 非法：${c.id}`).toBe(true)
      const [s0, s1] = c.sides
      expect(compareStamp(s0.stamp, s1.stamp) <= 0, `INV-8 冲突 ${c.id} sides 未按 stamp 升序`).toBe(true)
      if (compareStamp(s0.stamp, s1.stamp) === 0) {
        expect(
          canonicalJson(normVal(s0.value)) <= canonicalJson(normVal(s1.value)),
          `INV-8 冲突 ${c.id} 等戳 sides 未按 canonicalJson(value) 升序`,
        ).toBe(true)
      }
      const expectedId = makeConflictIdSync(c.kind, c.targetId, c.field, [s0.stamp, s1.stamp])
      expect(c.id, `INV-8 冲突 id 与确定性身份不符：${c.id}`).toBe(expectedId)
      // 参数交换对称
      const swappedId = makeConflictIdSync(c.kind, c.targetId, c.field, [s1.stamp, s0.stamp])
      expect(swappedId, `INV-8 冲突 ${c.id} id 对参数交换不对称`).toBe(c.id)
      expect(c.winner === 0 || c.winner === 1, `INV-8 冲突 ${c.id} winner 非法`).toBe(true)
      if (c.field !== 'present') {
        expect(c.winner, `INV-8 字段冲突 ${c.id} winner 应为较新/较大侧（1）`).toBe(1)
      }
      expect(typeof c.resolved, `INV-8 冲突 ${c.id} resolved 类型`).toBe('boolean')
      if (c.resolved) {
        resolvedCount++
        expect(c.resolvedStamp !== null, `INV-8 已解决冲突 ${c.id} 缺 resolvedStamp`).toBe(true)
      }
      if (i > 0) {
        expect(
          compareString(conflicts[i - 1]!.id, c.id) <= 0,
          `INV-8 冲突集合未按 id 排序：${conflicts[i - 1]!.id} > ${c.id}`,
        ).toBe(true)
      }
    }
    expect(resolvedCount, `INV-8 ${v.peer.name} 已解决冲突超过上限 100`).toBeLessThanOrEqual(100)
    expect(
      conflicts.length,
      `INV-8 ${v.peer.name} 冲突集合含未解决外的重复/非法记录`,
    ).toBeGreaterThanOrEqual(resolvedCount)
  }

  // ---- INV-9：合并纯函数性质（幂等 / 不改入参 / 对称）----
  if (opts.checkMergeAlgebra !== false) {
    const snaps = views.map((v) => {
      const fallback = v.state.headDoc
        ? { logicalTime: v.state.headDoc.logicalTime, deviceId: v.state.headDoc.deviceId }
        : { logicalTime: 1, deviceId: v.peer.deviceId }
      return normalizeSnapshot(
        {
          vault: stripVaultRev(v.vault),
          tombstones: v.state.workingMeta.tombstones,
          conflicts: v.state.workingMeta.conflicts,
          stamps: v.state.workingMeta.stamps,
        },
        fallback,
      )
    })
    for (let i = 0; i < snaps.length; i++) {
      const snap = snaps[i]!
      const before = canonicalJson(snap)
      const idem = mergeState(snap, snap, snap)
      expect(idem.createdConflicts, `INV-9 ${views[i]!.peer.name} merge(base,x,x) 不应产生冲突`).toEqual([])
      expect(
        canonicalJson(stripVaultRev(idem.snapshot.vault)),
        `INV-9 ${views[i]!.peer.name} merge(base,x,x) vault 不幂等`,
      ).toBe(canonicalJson(stripVaultRev(snap.vault)))
      expect(
        canonicalMeta(idem.snapshot),
        `INV-9 ${views[i]!.peer.name} merge(base,x,x) meta 不幂等`,
      ).toBe(canonicalMeta(snap))
      expect(canonicalJson(snap), `INV-9 mergeState 修改了入参`).toBe(before)
    }
    // 两个内容不同的实例快照：降级两方合并对称
    const aIdx = 0
    const bIdx = snaps.findIndex(
      (s, idx) => idx > 0 && canonicalJson(stripVaultRev(s.vault)) !== canonicalJson(stripVaultRev(snaps[0]!.vault)),
    )
    if (bIdx !== -1) {
      const a = snaps[aIdx]!
      const b = snaps[bIdx]!
      const rAB = mergeState(null, a, b)
      const rBA = mergeState(null, b, a)
      expect(
        canonicalJson(stripVaultRev(rAB.snapshot.vault)),
        'INV-9 两方合并 vault 不对称',
      ).toBe(canonicalJson(stripVaultRev(rBA.snapshot.vault)))
      expect(canonicalMeta(rAB.snapshot), 'INV-9 两方合并 meta 不对称').toBe(canonicalMeta(rBA.snapshot))
      const idsAB = rAB.snapshot.conflicts.map(conflictContentKey).sort()
      const idsBA = rBA.snapshot.conflicts.map(conflictContentKey).sort()
      expect(idsAB, 'INV-9 两方合并冲突集合不对称').toEqual(idsBA)
    }
  }

  // ---- INV-1 / INV-2：意图账本归宿 + 墓碑不复活 ----
  {
    const ledger: IntentLedger =
      opts.ledger === undefined
        ? []
        : Array.isArray(opts.ledger)
          ? (opts.ledger as IntentLedger)
          : (opts.ledger as { ops: IntentLedger }).ops
    const primary = views[0]!
    const entries = new Map<string, OtpEntry>(primary.vault.entries.map((e) => [e.uuid, e]))
    const tags = new Map<string, Tag>(primary.vault.tags.map((t) => [t.id, t]))
    const meta = primary.state.workingMeta
    const conflicts = meta.conflicts
    const tombstones: Tombstone[] = meta.tombstones

    // INV-2：墓碑与实体互斥（删除不复活；显式重建时墓碑必须已被移除）
    for (const t of tombstones) {
      expect(t.kind === 'entry' || t.kind === 'tag', `INV-2 墓碑 kind 非法：${t.id}`).toBe(true)
      expect(t.id.length > 0, 'INV-2 墓碑 id 为空').toBe(true)
      expect(t.stamp.logicalTime, `INV-2 墓碑 ${t.id} stamp 非负`).toBeGreaterThanOrEqual(0)
      const resurrected = t.kind === 'entry' ? entries.has(t.id) : tags.has(t.id)
      expect(
        resurrected,
        `INV-2 墓碑 ${t.kind}/${t.id} 与 vault 中实体同时存在（未走冲突/重建语义的复活）`,
      ).toBe(false)
    }

    /** 字段粒度豁免：仅同端后续写同字段/删除目标，或他端观察到等值字段后显式覆盖/删除才豁免该字段。 */
    const supersededField = (op: IntentLedgerOp, index: number, field: string): boolean => {
      for (let j = index + 1; j < ledger.length; j++) {
        const later = ledger[j]!
        const tokens = later.supersedes
        if (tokens !== undefined) {
          if (tokens.includes(`${op.opId}#field:${field}`)) return true
          if (tokens.includes(op.opId)) return true
        }
        if (later.peer !== op.peer) continue
        if (later.targetKind !== op.targetKind || later.targetId !== op.targetId) continue
        if (later.kind === 'entry-delete' || later.kind === 'tag-delete') return true
        if (later.kind === 'entry-tagIds' && field === 'tagIds') return true
        // 同端后续显式写入同一字段（含 recreate/tag-create/rename 的字段）覆盖先前该字段值
        if (later.fields !== undefined && Object.prototype.hasOwnProperty.call(later.fields, field)) {
          return true
        }
      }
      return false
    }

    const fieldValueSatisfied = (op: IntentLedgerOp, field: string, value: unknown): boolean => {
      if (op.targetKind === 'entry') {
        const e = entries.get(op.targetId)
        if (e !== undefined && sameValue((e as unknown as Record<string, unknown>)[field], value)) return true
      } else if (field === 'name') {
        const t = tags.get(op.targetId)
        if (t !== undefined && sameValue(t.name, value)) return true
      }
      const targetCanon = normCanon(value)
      for (const c of conflicts) {
        if (c.kind !== op.targetKind || c.targetId !== op.targetId) continue
        if (c.field !== 'present' && c.field !== field) continue
        if (containsValueDeep(c.base, targetCanon)) return true
        if (containsValueDeep(c.sides[0].value, targetCanon)) return true
        if (containsValueDeep(c.sides[1].value, targetCanon)) return true
      }
      return false
    }

    const addedTagIdsSatisfied = (op: IntentLedgerOp, index: number, el: string): boolean => {
      const e = entries.get(op.targetId)
      if (e !== undefined && Array.isArray(e.tagIds) && e.tagIds.includes(el)) return true
      const targetCanon = normCanon(el)
      for (const c of conflicts) {
        if (c.kind !== 'entry' || c.targetId !== op.targetId) continue
        if (c.field !== 'present' && c.field !== 'tagIds') continue
        if (
          containsValueDeep(c.base, targetCanon) ||
          containsValueDeep(c.sides[0].value, targetCanon) ||
          containsValueDeep(c.sides[1].value, targetCanon)
        ) {
          return true
        }
      }
      for (let j = index + 1; j < ledger.length; j++) {
        const later = ledger[j]!
        const tokens = later.supersedes
        if (tokens !== undefined) {
          if (tokens.includes(`${op.opId}#tagIds:${el}`)) return true
          if (tokens.includes(op.opId)) return true
        }
        if (later.peer !== op.peer) continue
        if (later.targetKind !== op.targetKind || later.targetId !== op.targetId) continue
        if (later.kind === 'entry-delete' || later.kind === 'tag-delete') return true
        if (later.kind === 'entry-tagIds') return true
        if (later.fields !== undefined && Object.prototype.hasOwnProperty.call(later.fields, 'tagIds')) return true
      }
      return false
    }

    const laterExplicitRecreate = (op: IntentLedgerOp, index: number): boolean =>
      ledger
        .slice(index + 1)
        .some(
          (o) =>
            o.targetKind === op.targetKind &&
            o.targetId === op.targetId &&
            (o.kind === 'entry-recreate' || o.kind === 'tag-recreate' || o.kind === 'tag-create'),
        )

    ledger.forEach((op, index) => {
      if (op.kind === 'resolve-conflict') {
        const c = conflicts.find((x) => x.id === op.conflictId)
        if (c !== undefined) {
          expect(c.resolved, `INV-1 已解决的冲突 ${op.conflictId} 在最终态回退为未解决`).toBe(true)
        } else {
          const resolvedCount = conflicts.filter((x) => x.resolved).length
          expect(
            resolvedCount,
            `INV-1 已解决冲突 ${op.conflictId} 在未达裁剪上限时丢失`,
          ).toBeGreaterThanOrEqual(100)
        }
        return
      }
      if (op.kind === 'entry-delete' || op.kind === 'tag-delete') {
        if (op.localCancel === true) return
        const present = op.targetKind === 'entry' ? entries.has(op.targetId) : tags.has(op.targetId)
        if (!present) {
          const hasTomb = tombstones.some((t) => t.kind === op.targetKind && t.id === op.targetId)
          expect(hasTomb, `INV-1/INV-2 删除 ${op.targetKind}/${op.targetId} 后既无实体也无墓碑`).toBe(true)
          return
        }
        // 实体保留：仅允许删改对撞（present 冲突）或后续显式重建
        const hasPresentConflict = conflicts.some(
          (c) => c.kind === op.targetKind && c.targetId === op.targetId && c.field === 'present',
        )
        expect(
          hasPresentConflict || laterExplicitRecreate(op, index),
          `INV-1/INV-2 删除 ${op.targetKind}/${op.targetId} 被静默复活（无 present 冲突也无显式重建）`,
        ).toBe(true)
        return
      }
      // 编辑/重建/tagIds/matchRules：逐字段校验不丢改动
      const fields = op.fields ?? {}
      for (const [field, value] of Object.entries(fields)) {
        if (fieldValueSatisfied(op, field, value)) continue
        if (supersededField(op, index, field)) continue
        failInvariant(
          `INV-1 丢失改动：${op.peer} ${op.kind} ${op.targetKind}/${op.targetId}.${field} 值 ${JSON.stringify(value)} 未出现在最终 vault 或冲突记录中`,
        )
      }
      for (const el of op.addedTagIds ?? []) {
        expect(
          addedTagIdsSatisfied(op, index, el),
          `INV-1 丢失改动：${op.peer} tagIds 新增元素 ${el}（${op.targetId}）未出现在最终 vault 或冲突记录中`,
        ).toBe(true)
      }
      if (op.kind === 'tag-create') {
        const t = tags.get(op.targetId)
        const presentConflict = conflicts.some(
          (c) => c.kind === 'tag' && c.targetId === op.targetId && c.field === 'present',
        )
        const laterDelete = ledger.slice(index + 1).some(
          (o) => o.kind === 'tag-delete' && o.targetId === op.targetId && o.targetKind === 'tag',
        )
        expect(
          t !== undefined || presentConflict || laterDelete,
          `INV-1 新增标签 ${op.targetId} 丢失`,
        ).toBe(true)
      }
    })
  }

  // ---- INV-4：稳态幂等零写（无 PUT/DELETE/MKCOL、无 revisions GET，仅 refs list/get）----
  if (opts.verifyZeroWrite) {
    const before = new Map<string, { head: string | null; vault: string; meta: string }>()
    for (const v of views) {
      before.set(v.peer.name, { head: v.state.localHead, vault: v.vaultCanon, meta: v.metaCanon })
    }
    const mark = server.mark()
    for (const v of views) {
      let res
      try {
        res = await v.peer.sync()
      } catch (err) {
        failInvariant(`INV-4 稳态再同步 ${v.peer.name} 抛错：${(err as Error).message}`)
      }
      expect(res.action, `INV-4 稳态再同步 ${v.peer.name} 应为 in-sync`).toBe('in-sync')
      if (res.action === 'in-sync') {
        expect(res.applied, `INV-4 稳态再同步 ${v.peer.name} 不应应用变更`).toBe(false)
      }
      const stateAfter = await v.peer.readState()
      const prev = before.get(v.peer.name)!
      expect(stateAfter.localHead, `INV-4 稳态再同步 ${v.peer.name} localHead 变化`).toBe(prev.head)
      expect(canonicalJson(stripVaultRev(await v.peer.readVault())), `INV-4 ${v.peer.name} vault 变化`).toBe(prev.vault)
      expect(canonicalMeta(stateAfter.workingMeta), `INV-4 ${v.peer.name} meta 变化`).toBe(prev.meta)
    }
    const round = server.since(mark)
    const writes = round.filter((e) => e.method === 'PUT' || e.method === 'DELETE' || e.method === 'MKCOL')
    expect(writes, `INV-4 稳态再同步出现写请求：${writes.map((e) => `${e.method} ${e.path}`).join(', ')}`).toEqual([])
    const revGets = round.filter((e) => e.method === 'GET' && pathUnder(e.path, revisionsPrefix))
    expect(revGets, `INV-4 稳态再同步出现 revisions GET（头未缓存）：${revGets.map((e) => e.path).join(', ')}`).toEqual([])
    const rootDir = trimTrailingSlashes(root)
    const refsDir = trimTrailingSlashes(refsPrefix)
    for (const e of round) {
      if (e.method === 'PROPFIND') {
        const p = trimTrailingSlashes(e.path.replace(/^\/+/, ''))
        expect(
          p === rootDir || p === refsDir || p === '',
          `INV-4 稳态出现非 refs 列表请求：PROPFIND ${e.path}`,
        ).toBe(true)
      } else {
        expect(e.method, `INV-4 稳态出现非 refs 读请求：${e.method} ${e.path}`).toBe('GET')
        expect(pathUnder(e.path, refsPrefix), `INV-4 稳态 GET 非 refs 对象：${e.path}`).toBe(true)
      }
    }
  }

  // ---- INV-11：租约互斥（无泄漏、被拒上下文零请求）----
  if (opts.rejectedClients !== undefined) {
    for (const e of server.log) {
      if (e.client !== null && opts.rejectedClients.includes(e.client)) {
        failInvariant(`INV-11 被拒上下文 ${e.client} 产生了云请求：${e.method} ${e.path}`)
      }
    }
  }
  {
    const probes: Array<{ lease: SyncLease; key: string; label: string }> = []
    for (const p of opts.leases ?? []) probes.push({ lease: p.lease, key: p.key, label: p.key })
    for (const peer of peers) {
      if (peer.lease instanceof MemorySyncLease) {
        probes.push({ lease: peer.lease, key: peer.sourceId, label: `${peer.name}:${peer.sourceId}` })
      }
    }
    for (const probe of probes) {
      let handle
      try {
        handle = await probe.lease.acquire(probe.key)
      } catch (err) {
        failInvariant(`INV-11 租约探针 ${probe.label} acquire 抛错：${(err as Error).message}`)
      }
      expect(handle, `INV-11 租约 ${probe.label} 在同步结束后仍被持有（泄漏/未释放）`).not.toBeNull()
      if (handle !== null) await handle.release()
    }
  }
}

/** 记录实例本地 head/ref 基线，供后续 assertAllInvariants({ refsBefore }) 断言 ref 不倒退。 */
export async function captureRefsBaseline(
  instances: readonly SyncPeer[],
  server: MockWebdav,
): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {}
  for (const peer of instances) out[peer.deviceId] = (await peer.readState()).localHead
  // 同时纳入云端当前全部 ref 头（可能包含非本测试实例的设备）
  const prefix = peerRoot(server, instances)
  for (const key of server.listKeys(prefix.refs, { includeHidden: true })) {
    if (!key.endsWith('.json')) continue
    const rel = key.slice(prefix.refs.length)
    if (rel.includes('/')) continue
    const dev = rel.slice(0, -'.json'.length)
    if (out[dev] !== undefined) continue
    const bytes = server.readObject(key)
    if (bytes === null) continue
    try {
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { head?: unknown }
      if (typeof parsed.head === 'string') out[dev] = parsed.head
    } catch {
      // 忽略畸形 ref（由 INV-5 报告）
    }
  }
  return out
}

function peerRoot(server: MockWebdav, instances: readonly SyncPeer[]): { refs: string } {
  void server
  const root = instances[0]?.root ?? ''
  return { refs: root === '' ? 'refs/' : `${root}/refs/` }
}

export type { SyncMetaState }
