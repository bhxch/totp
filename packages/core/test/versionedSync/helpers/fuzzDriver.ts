// packages/core/test/versionedSync/helpers/fuzzDriver.ts
// Task 16：固定种子随机化驱动（Q-01..Q-06）：3 实例随机编辑/同步顺序/故障注入/清理，
// 记录可复现失败记录 {seed, ops, plan, faults}，支持重放与丢弃式贪心缩减。
import { expect } from 'vitest'
import type { OtpEntry, Tag, Vault } from '../../../src/model'
import { canonicalJson } from '../../../src/cloud/canonical'
import { validateVaultObject } from '../../../src/storage/vaultStore'
import { resolveConflict } from '../../../src/sync/versioned/conflictResolution'
import { canonicalMeta, stripVaultRev } from '../../../src/sync/versioned/stamps'
import {
  createSeededRandom,
  createSyncEnv,
  type SyncEnv,
  type SyncPeer,
} from './syncFixture'
import type { FaultMatcher, FaultRuleHandle } from './mockWebdav'
import {
  assertAllInvariants,
  type IntentLedgerOp,
  type InvariantOptions,
} from './invariants'

const FUZZ_PASSWORD = 'fuzz-同步口令'
const PEER_NAMES = ['a', 'b', 'c', 'd', 'e'] as const
const ENTRY_IDS = ['fz-e0', 'fz-e1', 'fz-e2'] as const
const TAG_IDS = ['fz-t0', 'fz-t1'] as const
const SCALAR_FIELDS = ['issuer', 'label', 'secret', 'note', 'pin', 'pinned', 'digits', 'period', 'icon'] as const
const MATCH_STRATEGIES = ['host', 'exact', 'baseDomain', 'startsWith'] as const

export type FuzzOpKind =
  | 'add-entry'
  | 'edit-field'
  | 'edit-tagIds'
  | 'edit-matchRules'
  | 'delete-entry'
  | 'recreate-entry'
  | 'add-tag'
  | 'rename-tag'
  | 'delete-tag'
  | 'recreate-tag'
  | 'resolve-conflict'

export interface FuzzOp {
  id: string
  peer: number
  kind: FuzzOpKind
  targetId: string
  /** 写入的字段值（条目字段 / 标签 {name} / matchRules 数组） */
  fields?: Record<string, unknown>
  /** edit-tagIds 的目标标签与增删模式 */
  tagId?: string
  tagIdsMode?: 'add' | 'remove'
  /** resolve-conflict 选边与第几个未解决冲突 */
  pick?: 0 | 1
  conflictIndex?: number
}

export interface FuzzFault {
  /** 安装该故障的 plan 步骤下标（必为 sync 步骤） */
  at: number
  type:
    | 'putStatus'
    | 'afterCommit'
    | 'crash'
    | 'listStatus'
    | 'getStatus'
    | 'deleteStatus'
    | 'delayList'
    | 'hideRef'
  target?: 'revision' | 'ref'
  status?: number
  ms?: number
  /** 针对的 peer 下标（client 过滤；crash 时该 peer 重启） */
  peer?: number
}

export type FuzzPlanStep =
  | { kind: 'op'; opId: string }
  | { kind: 'sync'; peers: number[]; concurrent: boolean; historyWindow?: number }

export interface FuzzRecord {
  seed: number
  peerCount: number
  ops: FuzzOp[]
  plan: FuzzPlanStep[]
  faults: FuzzFault[]
}

export interface FuzzFaultStat {
  type: FuzzFault['type']
  at: number
  peer?: number
  /** 该故障是否真实命中（服务器日志出现对应 faultId / hideRef 后产生对应客户端的 PROPFIND 列表） */
  hit: boolean
}

export interface FuzzRunResult {
  final: { vault: string; meta: string; head: string | null; heads: Array<string | null> }
  ledger: IntentLedgerOp[]
  sentinels: string[]
  revisionCount: number
  faultStats: FuzzFaultStat[]
}

function compareString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function shuffle<T>(list: readonly T[], rng: () => number): T[] {
  const out = [...list]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    const tmp = out[i]!
    out[i] = out[j]!
    out[j] = tmp
  }
  return out
}

function pickOne<T>(list: readonly T[], rng: () => number): T {
  return list[Math.floor(rng() * list.length)]!
}

function fieldValue(field: (typeof SCALAR_FIELDS)[number], sentinel: string, rng: () => number): unknown {
  switch (field) {
    case 'issuer':
    case 'label':
    case 'secret':
    case 'note':
    case 'pin':
      return `${sentinel}-${field}`
    case 'pinned':
      return rng() < 0.5
    case 'digits':
      return rng() < 0.5 ? 6 : 8
    case 'period':
      return rng() < 0.5 ? 30 : 60
    case 'icon':
      return { kind: 'builtin', id: `${sentinel}-icon` }
  }
}

/** 由种子生成完整可复现的随机计划（ops + plan + faults）。 */
export function generateFuzzRecord(seed: number, opts: { peerCount?: number; opCount?: number; stageCount?: number; faultBudget?: number } = {}): FuzzRecord {
  const rng = createSeededRandom((seed ^ 0x9e3779b9) >>> 0)
  const peerCount = Math.min(opts.peerCount ?? 3, PEER_NAMES.length)
  const opCount = opts.opCount ?? 6 + Math.floor(rng() * 4)
  const stageCount = opts.stageCount ?? 3 + Math.floor(rng() * 2)
  const seedTag = (seed >>> 0).toString(36)
  let tokenCounter = 0
  const newSentinel = (): string => `SENT-${seedTag}-${(tokenCounter++).toString(36)}`

  // 把 op 分配进各阶段（阶段内连续执行后触发一次同步）
  const buckets = Array.from({ length: stageCount }, () => 0)
  for (let i = 0; i < opCount; i++) buckets[Math.floor(rng() * stageCount)]! += 1

  const ops: FuzzOp[] = []
  const plan: FuzzPlanStep[] = []
  const syncSteps: number[] = []
  let opIndex = 0

  const makeOp = (): FuzzOp => {
    const id = `fz-${seedTag}-op-${opIndex++}`
    const peer = Math.floor(rng() * peerCount)
    const roll = rng()
    let kind: FuzzOpKind
    if (roll < 0.14) kind = 'add-entry'
    else if (roll < 0.34) kind = 'edit-field'
    else if (roll < 0.44) kind = 'edit-tagIds'
    else if (roll < 0.54) kind = 'edit-matchRules'
    else if (roll < 0.64) kind = 'delete-entry'
    else if (roll < 0.72) kind = 'recreate-entry'
    else if (roll < 0.78) kind = 'add-tag'
    else if (roll < 0.84) kind = 'rename-tag'
    else if (roll < 0.90) kind = 'delete-tag'
    else if (roll < 0.94) kind = 'recreate-tag'
    else kind = 'resolve-conflict'

    if (kind === 'resolve-conflict') {
      return { id, peer, kind, targetId: '', pick: rng() < 0.5 ? 0 : 1, conflictIndex: Math.floor(rng() * 4) }
    }
    if (kind === 'edit-tagIds') {
      return {
        id,
        peer,
        kind,
        targetId: pickOne(ENTRY_IDS, rng),
        tagId: pickOne(TAG_IDS, rng),
        tagIdsMode: rng() < 0.65 ? 'add' : 'remove',
      }
    }
    if (kind === 'delete-entry' || kind === 'delete-tag') {
      return { id, peer, kind, targetId: pickOne(kind === 'delete-entry' ? ENTRY_IDS : TAG_IDS, rng) }
    }
    if (kind === 'add-tag' || kind === 'rename-tag' || kind === 'recreate-tag') {
      return {
        id,
        peer,
        kind,
        targetId: pickOne(TAG_IDS, rng),
        fields: { name: `${newSentinel()}-tag` },
      }
    }
    if (kind === 'edit-field') {
      const field = pickOne(SCALAR_FIELDS, rng)
      return { id, peer, kind, targetId: pickOne(ENTRY_IDS, rng), fields: { [field]: fieldValue(field, newSentinel(), rng) } }
    }
    if (kind === 'edit-matchRules') {
      return {
        id,
        peer,
        kind,
        targetId: pickOne(ENTRY_IDS, rng),
        fields: {
          matchRules: [{ strategy: pickOne(MATCH_STRATEGIES, rng), pattern: `${newSentinel()}.example` }],
        },
      }
    }
    // add-entry / recreate-entry
    const base = newSentinel()
    return {
      id,
      peer,
      kind,
      targetId: pickOne(ENTRY_IDS, rng),
      fields: {
        issuer: `${base}-issuer`,
        label: `${base}-label`,
        secret: `${base}-secret`,
        note: `${base}-note`,
      },
    }
  }

  for (let stage = 0; stage < stageCount; stage++) {
    for (let k = 0; k < buckets[stage]!; k++) {
      const op = makeOp()
      ops.push(op)
      plan.push({ kind: 'op', opId: op.id })
    }
    const allPeers = Array.from({ length: peerCount }, (_, i) => i)
    const roll = rng()
    let stepPeers: number[]
    let concurrent = false
    if (roll < 0.45) stepPeers = shuffle(allPeers, rng)
    else if (roll < 0.65) {
      stepPeers = rng() < 0.7 ? shuffle(allPeers, rng) : shuffle(allPeers, rng).slice(0, 2)
      concurrent = true
    } else if (roll < 0.85) stepPeers = [pickOne(allPeers, rng)]
    else stepPeers = shuffle(allPeers, rng).slice(0, Math.min(2, peerCount))
    // 清理窗口：一半种子在中间阶段确定性地注入小窗口；另有随机小窗口
    let historyWindow: number | undefined
    if ((seed % 2 === 0 && stage === Math.floor(stageCount / 2)) || rng() < 0.18) {
      historyWindow = rng() < 0.5 ? 1 : 2
    }
    syncSteps.push(plan.length)
    plan.push({ kind: 'sync', peers: stepPeers, concurrent, ...(historyWindow !== undefined ? { historyWindow } : {}) })
  }

  // 故障预算：每 4 个种子留 1 个无故障正常种子，其余 1..3 个故障，落在不同 sync 步骤
  const faultBudget = opts.faultBudget ?? (seed % 4 === 0 ? 0 : 1 + Math.floor(rng() * 2))
  const faults: FuzzFault[] = []
  const chosenSteps = shuffle(syncSteps, rng).slice(0, Math.min(faultBudget, syncSteps.length))
  const faultTypes: FuzzFault['type'][] = [
    'putStatus',
    'afterCommit',
    'crash',
    'putStatus',
    'afterCommit',
    'listStatus',
    'getStatus',
    'deleteStatus',
    'delayList',
    'hideRef',
  ]
  for (const at of chosenSteps.sort((a, b) => a - b)) {
    const step = plan[at] as Extract<FuzzPlanStep, { kind: 'sync' }>
    const targetPeer = step.peers[Math.floor(rng() * step.peers.length)]!
    let type = pickOne(faultTypes, rng)
    // deleteStatus 仅在会触发 GC DELETE 的小窗口步骤可命中；无小窗口时改用其他类型避免空转计划
    if (type === 'deleteStatus' && step.historyWindow === undefined) type = 'listStatus'
    if (type === 'hideRef') {
      faults.push({ at, type, peer: targetPeer })
    } else if (type === 'delayList') {
      faults.push({ at, type, ms: 5, peer: targetPeer })
    } else if (type === 'listStatus' || type === 'getStatus' || type === 'deleteStatus') {
      faults.push({ at, type, status: rng() < 0.7 ? 500 : 503, peer: targetPeer })
    } else {
      const target: 'revision' | 'ref' = rng() < 0.6 ? 'revision' : 'ref'
      faults.push({ at, type, target, status: 500, peer: targetPeer })
    }
  }

  return { seed, peerCount, ops, plan, faults }
}

// ---- 执行 ----

interface ExecContext {
  env: SyncEnv
  peers: SyncPeer[]
  ledger: IntentLedgerOp[]
  faultStats: FuzzFaultStat[]
}

function baseEntry(uuid: string, now: number, fields: Record<string, unknown> = {}): OtpEntry {
  return {
    uuid,
    type: 'totp',
    issuer: 'base-issuer',
    label: uuid,
    secret: 'JBSWY3DPEHPK3PXP',
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    tagIds: [],
    order: 0,
    createdAt: now,
    updatedAt: now,
    ...fields,
  } as OtpEntry
}

function sameVal(a: unknown, b: unknown): boolean {
  return canonicalJson(a === undefined ? null : a) === canonicalJson(b === undefined ? null : b)
}

function entityRecord(vault: Vault, kind: 'entry' | 'tag', id: string): Record<string, unknown> | undefined {
  if (kind === 'entry') return vault.entries.find((e) => e.uuid === id) as unknown as Record<string, unknown> | undefined
  return vault.tags.find((t) => t.id === id) as unknown as Record<string, unknown> | undefined
}

/** 先前账本操作在当前对端操作前被“观察到”的字段/元素粒度事实（用于字段级覆盖/删除因果）。 */
interface ObservedPrior {
  op: IntentLedgerOp
  /** 先前 op.fields 中与 preVault 实体当前值相等的字段名（仅这些字段算被观察到） */
  observedFields: string[]
  /** 先前 op.addedTagIds 中已出现在 preVault 实体 tagIds 的元素 */
  observedTagElements: string[]
  /** preVault 中实体缺失且先前 op 是删除：观察到该删除（重建时可豁免整条先前删除 op） */
  observedAbsent: boolean
}

function observePrior(
  preVault: Vault,
  prior: readonly IntentLedgerOp[],
  targetKind: 'entry' | 'tag',
  targetId: string,
): ObservedPrior[] {
  const entity = entityRecord(preVault, targetKind, targetId)
  const out: ObservedPrior[] = []
  for (const p of prior) {
    if (p.targetKind !== targetKind || p.targetId !== targetId) continue
    if (p.kind === 'resolve-conflict') continue
    if (p.kind === 'entry-delete' || p.kind === 'tag-delete') {
      if (entity === undefined) out.push({ op: p, observedFields: [], observedTagElements: [], observedAbsent: true })
      continue
    }
    if (entity === undefined) continue
    const observedFields: string[] = []
    if (p.fields !== undefined) {
      for (const [f, v] of Object.entries(p.fields)) {
        if (sameVal(entity[f], v)) observedFields.push(f)
      }
    }
    let observedTagElements: string[] = []
    if (p.addedTagIds !== undefined && p.addedTagIds.length > 0) {
      const ids = Array.isArray(entity.tagIds) ? (entity.tagIds as string[]) : []
      observedTagElements = p.addedTagIds.filter((el) => ids.includes(el))
    }
    if (observedFields.length > 0 || observedTagElements.length > 0) {
      out.push({ op: p, observedFields, observedTagElements, observedAbsent: false })
    }
  }
  return out
}

/** 字段粒度覆盖 token：仅同字段被新操作写入且先前等值被观察到时豁免该字段；tagIds 按元素豁免。 */
function computeWriteTokens(
  observed: readonly ObservedPrior[],
  newFields: Record<string, unknown> | undefined,
  newTagIds: readonly string[] | undefined,
): string[] {
  const tokens = new Set<string>()
  for (const o of observed) {
    if (o.observedAbsent) {
      tokens.add(o.op.opId)
      continue
    }
    if (newFields !== undefined) {
      for (const f of o.observedFields) {
        if (Object.prototype.hasOwnProperty.call(newFields, f)) tokens.add(`${o.op.opId}#field:${f}`)
      }
    }
    if (newTagIds !== undefined) {
      for (const el of o.observedTagElements) {
        if (!newTagIds.includes(el)) tokens.add(`${o.op.opId}#tagIds:${el}`)
      }
    }
  }
  return [...tokens]
}

/** 删除 token：仅对删除者本地观察到等值的字段/元素逐个豁免（跨端删改对撞下未观察到的值仍须保留在 vault/RC）。 */
function computeDeleteTokens(observed: readonly ObservedPrior[]): string[] {
  const tokens = new Set<string>()
  for (const o of observed) {
    if (o.observedAbsent) {
      tokens.add(o.op.opId)
      continue
    }
    for (const f of o.observedFields) tokens.add(`${o.op.opId}#field:${f}`)
    for (const el of o.observedTagElements) tokens.add(`${o.op.opId}#tagIds:${el}`)
  }
  return [...tokens]
}

function isTagOpKind(kind: FuzzOpKind): boolean {
  return kind === 'add-tag' || kind === 'rename-tag' || kind === 'delete-tag' || kind === 'recreate-tag'
}

async function executeOp(ctx: ExecContext, op: FuzzOp): Promise<void> {
  const peer = ctx.peers[op.peer]!
  peer.clock.advance(1000)
  const now = peer.clock.now()
  const vault = await peer.readVault()
  const state = await peer.readState()
  const push = (entry: Omit<IntentLedgerOp, 'opId' | 'seq' | 'peer'>): void => {
    ctx.ledger.push({ opId: op.id, seq: ctx.ledger.length, peer: peer.name, ...entry })
  }

  if (op.kind === 'resolve-conflict') {
    const unresolved = state.workingMeta.conflicts
      .filter((c) => !c.resolved)
      .sort((a, b) => compareString(a.id, b.id))
    if (unresolved.length === 0) return
    const conflict = unresolved[(op.conflictIndex ?? 0) % unresolved.length]!
    const pick: 0 | 1 = op.pick === 1 ? 1 : 0
    const stamp = { logicalTime: (state.headDoc?.logicalTime ?? 0) + 1, deviceId: peer.deviceId }
    const applied = resolveConflict(vault, state.workingMeta, conflict.id, pick, stamp, now)
    await peer.writeVault(applied.vault)
    await peer.writeState({ ...state, workingMeta: applied.meta })
    push({
      kind: 'resolve-conflict',
      targetKind: conflict.kind,
      targetId: conflict.targetId,
      conflictId: conflict.id,
      pick,
    })
    return
  }

  if (isTagOpKind(op.kind)) {
    const id = op.targetId
    const idx = vault.tags.findIndex((t) => t.id === id)
    const existing = idx >= 0 ? vault.tags[idx] : undefined
    const observed = observePrior(vault, ctx.ledger, 'tag', id)
    if (op.kind === 'delete-tag') {
      if (existing === undefined) return
      const headHas = state.headDoc !== null && state.headDoc.vault.tags.some((t) => t.id === id)
      vault.tags.splice(idx, 1)
      vault.updatedAt = now
      await peer.writeVault(vault)
      push({
        kind: 'tag-delete',
        targetKind: 'tag',
        targetId: id,
        localCancel: !headHas,
        supersedes: computeDeleteTokens(observed),
      })
      return
    }
    const name = typeof op.fields?.name === 'string' ? op.fields.name : ''
    let created = false
    if (existing === undefined) {
      vault.tags.push({ id, name } as Tag)
      created = true
    } else {
      existing.name = name
    }
    vault.updatedAt = now
    await peer.writeVault(vault)
    const ledgerKind: IntentLedgerOp['kind'] = created
      ? op.kind === 'add-tag'
        ? 'tag-create'
        : 'tag-recreate'
      : op.kind === 'recreate-tag'
        ? 'tag-recreate'
        : 'tag-name'
    push({
      kind: ledgerKind,
      targetKind: 'tag',
      targetId: id,
      fields: { name },
      supersedes: computeWriteTokens(observed, { name }, undefined),
    })
    return
  }

  // ---- 条目类操作 ----
  const id = op.targetId
  const idx = vault.entries.findIndex((e) => e.uuid === id)
  const existing = idx >= 0 ? vault.entries[idx] : undefined
  const observed = observePrior(vault, ctx.ledger, 'entry', id)

  if (op.kind === 'delete-entry') {
    if (existing === undefined) return
    const headHas = state.headDoc !== null && state.headDoc.vault.entries.some((e) => e.uuid === id)
    vault.entries.splice(idx, 1)
    vault.updatedAt = now
    await peer.writeVault(vault)
    push({
      kind: 'entry-delete',
      targetKind: 'entry',
      targetId: id,
      localCancel: !headHas,
      supersedes: computeDeleteTokens(observed),
    })
    return
  }

  if (op.kind === 'edit-tagIds') {
    let entry = existing
    let created = false
    if (entry === undefined) {
      entry = baseEntry(id, now)
      vault.entries.push(entry)
      created = true
    }
    const currentIds = Array.isArray(entry.tagIds) ? [...entry.tagIds] : []
    let added: string[] = []
    if (op.tagIdsMode === 'remove') {
      entry.tagIds = currentIds.filter((t) => t !== op.tagId).sort(compareString)
    } else {
      const set = new Set(currentIds)
      if (op.tagId !== undefined && !set.has(op.tagId)) added = [op.tagId]
      if (op.tagId !== undefined) set.add(op.tagId)
      entry.tagIds = [...set].sort(compareString)
    }
    entry.updatedAt = now
    vault.updatedAt = now
    await peer.writeVault(vault)
    // 缺实体时仅合成必需默认字段（不记为用户改动）；账本只记实际 tagIds 增删（addedTagIds）
    push({
      kind: created ? 'entry-recreate' : 'entry-tagIds',
      targetKind: 'entry',
      targetId: id,
      ...(added.length > 0 ? { addedTagIds: added } : {}),
      supersedes: computeWriteTokens(observed, undefined, entry.tagIds),
    })
    return
  }

  // add-entry / edit-field / edit-matchRules / recreate-entry：字段写入（缺实体时创建）
  const fieldsWritten = op.fields ?? {}
  let created = false
  if (existing === undefined) {
    const entry = baseEntry(id, now, fieldsWritten)
    vault.entries.push(entry)
    created = true
  } else {
    Object.assign(existing, fieldsWritten)
    existing.updatedAt = now
  }
  vault.updatedAt = now
  await peer.writeVault(vault)
  // 缺实体时 baseEntry 合成的必需默认字段不是用户改动意图：账本只记录 op.fields 实际写入的字段
  push({
    kind: created ? 'entry-recreate' : op.kind === 'edit-matchRules' ? 'entry-matchRules' : 'entry-fields',
    targetKind: 'entry',
    targetId: id,
    fields: { ...fieldsWritten },
    supersedes: computeWriteTokens(observed, fieldsWritten, undefined),
  })
}

function faultMatcherFor(fault: FuzzFault, root: string, peers: SyncPeer[]): { matcher: FaultMatcher; action: Parameters<SyncEnv['server']['control']['inject']>[0]['action']; crashPeer?: number } | 'hide' {
  const peer = fault.peer !== undefined ? peers[fault.peer]! : undefined
  const client = peer?.name
  const refPath = (p: SyncPeer): string => `${root}/refs/${p.deviceId}.json`
  const refMatch = peer !== undefined ? refPath(peer) : `${root}/refs/`
  const base = (method: string, path: string | RegExp): FaultMatcher => ({
    method,
    path,
    ...(client !== undefined ? { client } : {}),
  })
  switch (fault.type) {
    case 'hideRef':
      return 'hide'
    case 'delayList':
      return {
        matcher: { method: 'PROPFIND', ...(client !== undefined ? { client } : {}) },
        action: { type: 'delay', ms: fault.ms ?? 5 },
      }
    case 'listStatus':
      return {
        matcher: { method: 'PROPFIND', ...(client !== undefined ? { client } : {}) },
        action: { type: 'status', status: fault.status ?? 500 },
      }
    case 'getStatus':
      return {
        matcher: base('GET', `${root}/revisions/`),
        action: { type: 'status', status: fault.status ?? 500 },
      }
    case 'deleteStatus':
      return {
        matcher: base('DELETE', `${root}/revisions/`),
        action: { type: 'status', status: fault.status ?? 500 },
      }
    case 'putStatus':
      return {
        matcher: base('PUT', fault.target === 'ref' ? refMatch : `${root}/revisions/`),
        action: { type: 'status', status: fault.status ?? 500 },
      }
    case 'afterCommit':
      return {
        matcher: base('PUT', fault.target === 'ref' ? refMatch : `${root}/revisions/`),
        action: { type: 'status', status: fault.status ?? 500, afterCommit: true },
      }
    case 'crash':
      return {
        matcher: base('PUT', fault.target === 'ref' ? refMatch : `${root}/revisions/`),
        action: {
          type: 'status',
          status: 500,
          // 修订 PUT 提交后崩溃（响应丢失）；ref PUT 前崩溃（未提交）
          afterCommit: fault.target !== 'ref',
        },
        crashPeer: fault.peer,
      }
  }
}

async function runSyncStep(
  ctx: ExecContext,
  step: Extract<FuzzPlanStep, { kind: 'sync' }>,
  fault: FuzzFault | undefined,
  stepIndex: number,
): Promise<void> {
  const root = ctx.env.root
  const handles: FaultRuleHandle[] = []
  const crashPeers = new Set<number>()
  let injectedHandleId: number | null = null
  let hidePeer: SyncPeer | null = null
  if (fault !== undefined) {
    if (fault.type === 'hideRef') {
      hidePeer = ctx.peers[fault.peer ?? step.peers[0]!]!
      ctx.env.server.control.hideFromList(`${root}/refs/${hidePeer.deviceId}.json`, 1)
    } else {
      const built = faultMatcherFor(fault, root, ctx.peers)
      if (built !== 'hide') {
        const handle = ctx.env.server.control.inject({ match: built.matcher, action: built.action })
        handles.push(handle)
        injectedHandleId = handle.id
        if (built.crashPeer !== undefined) crashPeers.add(built.crashPeer)
      }
    }
  }
  const overrides = step.historyWindow !== undefined ? { historyWindow: step.historyWindow } : {}
  const mark = ctx.env.server.mark()
  let failure: unknown
  try {
    const run = (idx: number): Promise<unknown> => {
      const p = ctx.peers[idx]!
      return p.sync(overrides)
    }
    if (step.concurrent) {
      const settled = await Promise.allSettled(step.peers.map(run))
      const rejected = settled.find((s) => s.status === 'rejected') as PromiseRejectedResult | undefined
      if (rejected !== undefined) failure = rejected.reason
    } else {
      for (const idx of step.peers) {
        try {
          await run(idx)
        } catch (err) {
          failure = err
          break
        }
      }
    }
    if (failure !== undefined) {
      // 仅当本步确有故障规则命中日志（faultIds）时才视为预期故障；hideRef 注入不产生 faultId，
      // 任何异常都视为无关异常照常抛出，避免吞掉真实错误（M3）。
      const faultMatched =
        injectedHandleId !== null && ctx.env.server.since(mark).some((e) => e.faultIds.includes(injectedHandleId))
      if (!faultMatched) throw failure
    }
  } finally {
    if (fault !== undefined) {
      const log = ctx.env.server.since(mark)
      const hit =
        hidePeer !== null
          ? log.some((e) => e.method === 'PROPFIND' && e.client === hidePeer!.name)
          : injectedHandleId !== null && log.some((e) => e.faultIds.includes(injectedHandleId))
      ctx.faultStats.push({ type: fault.type, at: stepIndex, peer: fault.peer, hit })
    }
    for (const h of handles) h.dispose()
    if (hidePeer !== null) ctx.env.server.control.clearHidden()
    for (const idx of crashPeers) {
      try {
        await ctx.peers[idx]!.restart()
      } catch {
        // restart 仅替换 store；失败不掩盖原错误
      }
    }
  }
}

async function assertLight(peers: readonly SyncPeer[]): Promise<void> {
  for (const p of peers) {
    const vault = await p.readVault()
    validateVaultObject(vault)
    const state = await p.readState()
    expect(state.localHead, `${p.name} localHead 与 headDoc 不一致`).toBe(state.headDoc ? state.headDoc.id : null)
    const ids = new Set<string>()
    for (const c of state.workingMeta.conflicts) {
      expect(ids.has(c.id), `${p.name} 冲突 id 重复：${c.id}`).toBe(false)
      ids.add(c.id)
    }
  }
}

async function isConverged(peers: readonly SyncPeer[]): Promise<boolean> {
  const snaps = await Promise.all(
    peers.map(async (p) => ({
      vault: canonicalJson(stripVaultRev(await p.readVault())),
      meta: canonicalMeta((await p.readState()).workingMeta),
    })),
  )
  return snaps.every((s) => s.vault === snaps[0]!.vault && s.meta === snaps[0]!.meta)
}

async function drainAll(peers: readonly SyncPeer[], maxRounds = 10): Promise<void> {
  for (let round = 0; round < maxRounds; round++) {
    let allInSync = true
    for (const p of peers) {
      const res = await p.sync()
      if (res.action === 'busy') throw new Error(`fuzz 排空遇到 busy（租约泄漏）：${p.name}`)
      if (res.action !== 'in-sync') allInSync = false
    }
    if (allInSync) return
  }
  throw new Error(`fuzz 未在 ${maxRounds} 轮内排空收敛`)
}

function collectSentinels(ops: readonly FuzzOp[]): string[] {
  const out = new Set<string>()
  const walk = (v: unknown): void => {
    if (typeof v === 'string') {
      if (v.includes('SENT-')) out.add(v)
      return
    }
    if (Array.isArray(v)) {
      for (const x of v) walk(x)
      return
    }
    if (v !== null && typeof v === 'object') {
      for (const x of Object.values(v as Record<string, unknown>)) walk(x)
    }
  }
  for (const op of ops) walk(op.fields)
  return [...out]
}

function minHistoryWindow(plan: readonly FuzzPlanStep[]): number {
  let min = 64
  for (const s of plan) {
    if (s.kind === 'sync' && s.historyWindow !== undefined) min = Math.min(min, s.historyWindow)
  }
  return min
}

/** 执行一份记录（重放与随机生成共用同一入口）；失败时抛错，成功返回最终收敛快照。 */
export async function runFuzzRecord(record: FuzzRecord): Promise<FuzzRunResult> {
  const env = await createSyncEnv({ profile: 'fast', password: FUZZ_PASSWORD })
  try {
    const peers: SyncPeer[] = []
    for (let i = 0; i < record.peerCount; i++) {
      peers.push(
        env.addPeer(PEER_NAMES[i]!, {
          seed: (100003 * (i + 1) + record.seed) >>> 0,
          now: undefined,
        }),
      )
    }
    const sentinels = collectSentinels(record.ops)
    const ctx: ExecContext = { env, peers, ledger: [], faultStats: [] }
    const opsById = new Map(record.ops.map((o) => [o.id, o]))
    const faultsByAt = new Map<number, FuzzFault>()
    for (const f of record.faults) faultsByAt.set(f.at, f)
    const syncIndices = record.plan.map((s, i) => (s.kind === 'sync' ? i : -1)).filter((i) => i >= 0)
    // 每轮随机抽样：奇数种子在随机 sync 步骤后（若已收敛）做一次中途全量不变量抽查；每次种子排空后仍全量校验
    const sampleOrdinal = syncIndices.length === 0 || record.seed % 2 === 0 ? -1 : record.seed % syncIndices.length
    const historyWindow = minHistoryWindow(record.plan)
    let syncOrdinal = 0
    let midSampled = false

    const midOptions = (): InvariantOptions => ({
      instances: peers,
      server: env.server,
      ledger: ctx.ledger.slice(),
      sentinels,
      requireUuidRevisionIds: true,
      expectConverged: true,
      verifyZeroWrite: false,
      checkMergeAlgebra: false,
      allowMissingParents: true,
      historyWindow,
      allowOrphanRevisions: true,
    })

    for (let stepIndex = 0; stepIndex < record.plan.length; stepIndex++) {
      const step = record.plan[stepIndex]!
      if (step.kind === 'op') {
        const op = opsById.get(step.opId)
        if (op === undefined) throw new Error(`fuzz 记录缺少 op：${step.opId}`)
        await executeOp(ctx, op)
      } else {
        const fault = faultsByAt.get(stepIndex)
        await runSyncStep(ctx, step, fault, stepIndex)
        await assertLight(peers)
        if (!midSampled && sampleOrdinal >= 0 && syncOrdinal >= sampleOrdinal && (await isConverged(peers))) {
          await assertAllInvariants(midOptions())
          midSampled = true
        }
        syncOrdinal++
      }
    }
    env.server.control.clearFaults()
    env.server.control.clearHidden()
    await drainAll(peers)
    await assertAllInvariants({
      instances: peers,
      server: env.server,
      ledger: ctx.ledger.slice(),
      sentinels,
      requireUuidRevisionIds: true,
      expectConverged: true,
      verifyZeroWrite: true,
      checkMergeAlgebra: true,
      allowMissingParents: true,
      historyWindow,
      allowOrphanRevisions: true,
    })
    const first = peers[0]!
    const vault = await first.readVault()
    const state = await first.readState()
    const heads = await Promise.all(peers.map(async (p) => (await p.readState()).localHead))
    // 修订数直接按对象 key 统计（避免再次全量解密整图拖慢随机化测试）
    const rootPrefix = env.root === '' ? '' : `${env.root}/`
    const revisionCount = env.server
      .listKeys(`${rootPrefix}revisions/`, { includeHidden: true })
      .filter((k) => k.endsWith('.rev')).length
    return {
      final: {
        vault: canonicalJson(stripVaultRev(vault)),
        meta: canonicalMeta(state.workingMeta),
        head: state.localHead,
        heads,
      },
      ledger: ctx.ledger.slice(),
      sentinels,
      revisionCount,
      faultStats: ctx.faultStats.slice(),
    }
  } finally {
    await env.close()
  }
}

/** 生成并执行指定种子；失败时在错误信息中附带可复现记录（seed/ops/plan/faults）。 */
export async function runFuzzSeed(
  seed: number,
  opts: { peerCount?: number; opCount?: number; stageCount?: number; faultBudget?: number } = {},
): Promise<{ record: FuzzRecord; result: FuzzRunResult }> {
  const record = generateFuzzRecord(seed, opts)
  try {
    const result = await runFuzzRecord(record)
    return { record, result }
  } catch (err) {
    const detail = err instanceof Error ? err.stack ?? err.message : String(err)
    throw new Error(`[fuzz] seed=${seed} 失败，可复现记录：\n${JSON.stringify(record)}\n${detail}`)
  }
}

function cloneRecord(record: FuzzRecord): FuzzRecord {
  return JSON.parse(JSON.stringify(record)) as FuzzRecord
}

function removeOp(record: FuzzRecord, opId: string): FuzzRecord {
  const next = cloneRecord(record)
  next.ops = next.ops.filter((o) => o.id !== opId)
  const newPlan: FuzzPlanStep[] = []
  const oldToNew = new Map<number, number>()
  record.plan.forEach((step, oldIdx) => {
    if (step.kind === 'op' && step.opId === opId) return
    oldToNew.set(oldIdx, newPlan.length)
    newPlan.push(step)
  })
  // plan 步骤减少后重映射故障位置；落在被删步骤（不可能，故障只在 sync）时丢弃
  const faults: FuzzFault[] = []
  for (const f of record.faults) {
    const mapped = oldToNew.get(f.at)
    if (mapped === undefined) continue
    faults.push({ ...f, at: mapped })
  }
  next.plan = newPlan
  next.faults = faults
  return next
}

function removeFault(record: FuzzRecord, index: number): FuzzRecord {
  const next = cloneRecord(record)
  next.faults = next.faults.filter((_, i) => i !== index)
  return next
}

/**
 * 丢弃式贪心缩减：逐一尝试删除 op（连同 plan 中对应 op 步骤）与 fault，
 * 若 stillFails(candidate) 仍为真（记录仍失败）则保留删除。返回缩减后的记录。
 */
export async function shrinkFuzzRecord(
  record: FuzzRecord,
  stillFails: (candidate: FuzzRecord) => Promise<boolean>,
  maxPasses = 2,
): Promise<FuzzRecord> {
  let current = cloneRecord(record)
  for (let pass = 0; pass < maxPasses; pass++) {
    let changed = false
    for (const op of [...current.ops]) {
      const candidate = removeOp(current, op.id)
      if (await stillFails(candidate)) {
        current = candidate
        changed = true
      }
    }
    for (let i = current.faults.length - 1; i >= 0; i--) {
      const candidate = removeFault(current, i)
      if (await stillFails(candidate)) {
        current = candidate
        changed = true
      }
    }
    if (!changed) break
  }
  return current
}

/** 重放记录并返回是否失败（供真实故障种子缩减使用）。 */
export async function replayFuzzRecordFails(record: FuzzRecord): Promise<boolean> {
  try {
    await runFuzzRecord(record)
    return false
  } catch {
    return true
  }
}

/** 对一份记录构造与同 ops 不同 sync 顺序的 plan（Q-06 顺序无关性测试用）。 */
export function withPlan(record: FuzzRecord, plan: FuzzPlanStep[], faults: FuzzFault[] = []): FuzzRecord {
  return { ...cloneRecord(record), plan: clonePlan(plan), faults: JSON.parse(JSON.stringify(faults)) as FuzzFault[] }
}

function clonePlan(plan: readonly FuzzPlanStep[]): FuzzPlanStep[] {
  return JSON.parse(JSON.stringify(plan)) as FuzzPlanStep[]
}

