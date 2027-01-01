// packages/core/test/versionedSync/dagBoundary.test.ts
// Task 16：DAG 边界场景 G-01..G-08、G-10、G-11（G-09 等价去重见 concurrency.test.ts）。
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OtpEntry, Tag, Vault } from '../../src/model'
import { canonicalJson } from '../../src/cloud/canonical'
import { aesGcmEncrypt, bytesToBase64, deriveKek, randomBytes } from '../../src/crypto/aesgcm'
import { RevisionGraph, synthesizeBaseSnapshot } from '../../src/sync/versioned/dag'
import { docToSnapshot, mergeState } from '../../src/sync/versioned/mergeState'
import { parseRef } from '../../src/sync/versioned/revisionDoc'
import { canonicalMeta, snapshotFromVault, stripVaultRev } from '../../src/sync/versioned/stamps'
import type { RevisionDoc } from '../../src/sync/versioned/types'
import {
  convergenceSnapshot,
  createSyncEnv,
  converged,
  drain,
  edit,
  sync,
  type SyncEnv,
  type SyncPeer,
} from './helpers/syncFixture'
import { assertAllInvariants } from './helpers/invariants'
import { expectNoViolations, expectZeroWrite, putCounts } from './helpers/webdavAssertions'

const envs: SyncEnv[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const env of envs.splice(0)) await env.close()
})

async function makeEnv(): Promise<SyncEnv> {
  const env = await createSyncEnv()
  envs.push(env)
  return env
}

function mkEntry(uuid: string, overrides: Partial<OtpEntry> = {}): OtpEntry {
  return {
    uuid,
    type: 'totp',
    issuer: 'Issuer',
    label: uuid,
    secret: 'JBSWY3DPEHPK3PXP',
    algorithm: 'SHA1',
    digits: 6,
    period: 30,
    tagIds: [],
    order: 0,
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  }
}

function mkTag(id: string, name: string): Tag {
  return { id, name }
}

function mkVault(entries: OtpEntry[] = [], tags: Tag[] = [], updatedAt = 1000): Vault {
  return { version: 2, entries, tags, updatedAt }
}

function findEntry(vault: Vault, uuid: string): OtpEntry {
  const found = vault.entries.find((e) => e.uuid === uuid)
  if (!found) throw new Error(`缺少条目 ${uuid}`)
  return found
}

function notBusy<T extends { action: string }>(r: T): Exclude<T, { action: 'busy' }> {
  if (r.action === 'busy') throw new Error('unexpected busy')
  return r as Exclude<T, { action: 'busy' }>
}

async function setupPeers(base: Vault, names: readonly string[]): Promise<{ env: SyncEnv; peers: SyncPeer[] }> {
  const env = await makeEnv()
  const first = env.addPeer(names[0]!)
  await first.writeVault(base)
  await sync(first)
  const peers = [first]
  for (const name of names.slice(1)) {
    const p = env.addPeer(name)
    await sync(p)
    peers.push(p)
  }
  return { env, peers }
}

/** 独立发布一个本地头：本次 list refs 暂时隐藏其他 peer 的 ref。 */
async function syncIsolated(
  env: SyncEnv,
  peer: SyncPeer,
  overrides?: Parameters<SyncPeer['sync']>[0],
): Promise<Awaited<ReturnType<SyncPeer['sync']>>> {
  for (const other of env.peers) {
    if (other !== peer) env.server.hideFromList(`${env.root}/refs/${other.deviceId}.json`, 1)
  }
  try {
    return await peer.sync(overrides)
  } finally {
    env.server.clearHidden()
  }
}

/** 种子/恶意图测试专用：以 envelope 最低 KDF 钳制参数（m=1024/t=1/p=1）快速生成合法密文（绕过 encode 校验）。 */
async function encodeRawDoc(doc: RevisionDoc, password: string): Promise<Uint8Array> {
  const plain = JSON.stringify(doc)
  const salt = randomBytes(16)
  const dek = randomBytes(32)
  const kek = await deriveKek(password, salt, { m: 1024, t: 1, p: 1 })
  const wrapNonce = randomBytes(12)
  const wrappedDek = await aesGcmEncrypt(kek, dek, wrapNonce)
  const dataNonce = randomBytes(12)
  const ciphertext = await aesGcmEncrypt(dek, new TextEncoder().encode(plain), dataNonce)
  const envelope = {
    v: 2,
    kdf: { alg: 'argon2id', profile: 'fast', m: 1024, t: 1, p: 1, salt: bytesToBase64(salt) },
    wrapNonce: bytesToBase64(wrapNonce),
    wrappedDek: bytesToBase64(wrappedDek),
    aead: 'aes-256-gcm',
    dataNonce: bytesToBase64(dataNonce),
    ciphertext: bytesToBase64(ciphertext),
  }
  return new TextEncoder().encode(JSON.stringify(envelope))
}

function makeDoc(
  id: string,
  parents: string[],
  generation: number,
  logicalTime: number,
  deviceId: string,
  vault: Vault,
): RevisionDoc {
  return {
    format: 1,
    id,
    parents,
    deviceId,
    generation,
    logicalTime,
    createdAt: 1000 + logicalTime,
    ...snapshotFromVault(vault, { logicalTime, deviceId }),
  }
}

describe('G-01 分叉头合并修订父集/代数/身份', () => {
  it('MR parents = 去重排序的 [localHead, ...未包含远端头]，generation/logicalTime 与 id 自洽', async () => {
    const base = mkVault([mkEntry('base')])
    const { env, peers } = await setupPeers(base, ['a', 'b', 'c'])
    const [a, b, c] = peers as [SyncPeer, SyncPeer, SyncPeer]

    const rootId = (await a.readState()).localHead!
    await edit(b, (v) => { v.entries.push(mkEntry('b1', { order: 1 })); v.updatedAt = 2001 })
    const headB = notBusy(await syncIsolated(env, b)).newRevisionId!
    await edit(c, (v) => { v.entries.push(mkEntry('c1', { order: 2 })); v.updatedAt = 2002 })
    const headC = notBusy(await syncIsolated(env, c)).newRevisionId!

    await edit(a, (v) => { v.entries.push(mkEntry('a1', { order: 3 })); v.updatedAt = 2003 })
    const ra = notBusy(await sync(a))
    expect(ra.action).toBe('merged')
    const mrId = ra.newRevisionId!
    const graph = await env.loadGraph()
    const mr = graph.nodes.get(mrId)
    expect(mr, 'MR 文档须以自身 id 为文件名存在').toBeDefined()
    const headA = mr!.parents.find((id) => id !== headB && id !== headC)!
    expect(headA).toBeDefined()
    expect(mr!.parents).toEqual([headA, headB, headC].sort())
    const parents = mr!.parents.map((id) => graph.nodes.get(id)!)
    expect(parents.every((p) => p !== undefined)).toBe(true)
    expect(mr!.generation).toBe(Math.max(...parents.map((p) => p.generation)) + 1)
    expect(mr!.logicalTime).toBe(Math.max(...parents.map((p) => p.logicalTime)) + 1)
    expect(mr!.deviceId).toBe(a.deviceId)
    expect(mr!.parents).not.toContain(rootId)
    await drain([a, b, c])
    expect(await converged([a, b, c])).toBe(true)
    expectNoViolations(env.server)
  })
})

describe('G-02 已包含头不重复作为父（最小父集）', () => {
  it('共享祖先 headB1 被双方头包含时 MR 仅保留 [a2,b2]，不列冗余祖先', async () => {
    const base = mkVault([mkEntry('e1')])
    const { env, peers } = await setupPeers(base, ['a', 'b'])
    const [a, b] = peers as [SyncPeer, SyncPeer]

    await edit(b, (v) => { findEntry(v, 'e1').note = 'b1'; v.updatedAt = 2001 })
    const headB1 = notBusy(await sync(b)).newRevisionId!
    // A 快进到 B1（A 的 localHead 已包含 B 的头）
    expect(notBusy(await sync(a)).action).toBe('downloaded')
    expect((await a.readState()).localHead).toBe(headB1)

    await edit(a, (v) => { findEntry(v, 'e1').issuer = 'a2'; v.updatedAt = 2002 })
    const a2 = (await a.readState()).localHead // 尚未同步；本地提交将在 sync 内生成
    void a2
    await edit(b, (v) => { v.entries.push(mkEntry('b2', { order: 1 })); v.updatedAt = 2003 })
    const headB2 = notBusy(await sync(b)).newRevisionId!

    const ra = notBusy(await sync(a))
    expect(ra.action).toBe('merged')
    const graph = await env.loadGraph()
    const mr = graph.nodes.get(ra.newRevisionId!)!
    const localCommit = mr.parents.find((id) => id !== headB2)!
    expect(mr.parents).toEqual([localCommit, headB2].sort())
    expect(mr.parents).not.toContain(headB1)
    expect(mr.parents).not.toContain(graph.roots[0]!.id)
    expect(mr.parents).toHaveLength(2)
    const parentDocs = mr.parents.map((id) => graph.nodes.get(id)!)
    expect(parentDocs.every((p) => p !== undefined)).toBe(true)
    expect(mr.generation).toBe(Math.max(...parentDocs.map((p) => p.generation)) + 1)
    expect(mr.logicalTime).toBe(Math.max(...parentDocs.map((p) => p.logicalTime)) + 1)
    // headB1 是 localCommit 与 headB2 的共同祖先，位于 MR 父集之下
    expect(graph.isAncestor(headB1, localCommit)).toBe(true)
    expect(graph.isAncestor(headB1, headB2)).toBe(true)
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
  })
})

describe('G-03 快进：单远端头且本端头为其祖先', () => {
  it('应用 B 快照、localHead=远端头、无新修订 PUT、own ref 指向远端头、下轮零写', async () => {
    const base = mkVault([mkEntry('e1')])
    const { env, peers } = await setupPeers(base, ['a', 'b'])
    const [a, b] = peers as [SyncPeer, SyncPeer]
    await edit(b, (v) => { findEntry(v, 'e1').note = 'from-b'; v.updatedAt = 2001 })
    const headB = notBusy(await sync(b)).newRevisionId!
    const graphBefore = await env.loadGraph()

    const mark = env.server.mark()
    const ra = notBusy(await sync(a))
    expect(ra.action).toBe('downloaded')
    expect(ra.newRevisionId).toBeUndefined()
    expect((await a.readState()).localHead).toBe(headB)
    expect(findEntry(await a.readVault(), 'e1').note).toBe('from-b')
    const state = await a.readState()
    expect(state.headDoc!.id).toBe(headB)
    expect(canonicalJson(stripVaultRev(state.headDoc!.vault))).toBe(canonicalJson(stripVaultRev(await a.readVault())))
    expect(canonicalMeta({ tombstones: state.headDoc!.tombstones, conflicts: state.headDoc!.conflicts, stamps: state.headDoc!.stamps }))
      .toBe(canonicalMeta(state.workingMeta))
    const round = env.server.since(mark)
    expect(putCounts(round, /\/revisions\//)).toEqual({})
    expect(round.filter((e) => e.method === 'DELETE')).toEqual([])
    expect(putCounts(round, new RegExp(`/refs/${a.deviceId}\\.json`))).toEqual({
      [`${env.root}/refs/${a.deviceId}.json`]: 1,
    })
    // A 的 own ref 指向远端头（允许指向他人修订）
    const ownRef = parseRef(env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)!)!
    expect(ownRef.head).toBe(headB)
    const graphAfter = await env.loadGraph()
    expect(graphAfter.nodes.size).toBe(graphBefore.nodes.size)
    // 下一轮零写（不新增修订、不 PUT ref）
    const mark2 = env.server.mark()
    expect(notBusy(await sync(a)).action).toBe('in-sync')
    expectZeroWrite(env.server, mark2)
    expect(await converged([a, b])).toBe(true)
    await assertAllInvariants({ instances: [a, b], server: env.server, verifyZeroWrite: true })
  })
})

describe('G-04 快进反例：本地脏 / 两个远端头 / 分叉头必须合并', () => {
  it('(a) 本地脏 + 单远端头（后代）：不得快进，产生 MR 且本地修改保留', async () => {
    const { env, peers } = await setupPeers(mkVault([mkEntry('e1'), mkEntry('e2')]), ['a', 'b'])
    const [a, b] = peers as [SyncPeer, SyncPeer]
    await edit(b, (v) => { findEntry(v, 'e1').note = 'b'; v.updatedAt = 2001 })
    const headB = notBusy(await sync(b)).newRevisionId!
    await edit(a, (v) => { findEntry(v, 'e2').note = 'a-local'; v.updatedAt = 2002 })
    const ra = notBusy(await sync(a))
    expect(ra.action).toBe('merged')
    expect(ra.newRevisionId).toBeDefined()
    const v = await a.readVault()
    expect(findEntry(v, 'e1').note).toBe('b')
    expect(findEntry(v, 'e2').note).toBe('a-local')
    const graph = await env.loadGraph()
    const mr = graph.nodes.get(ra.newRevisionId!)!
    expect(mr.parents).toContain(headB)
    expect(mr.parents).toHaveLength(2)
  })

  it('(b) 两个远端头：即使本地干净也不快进，MR 父集为两个远端头', async () => {
    const { env, peers } = await setupPeers(mkVault([mkEntry('e1')]), ['a', 'b', 'c'])
    const [a, b, c] = peers as [SyncPeer, SyncPeer, SyncPeer]
    await edit(b, (v) => { v.entries.push(mkEntry('b1', { order: 1 })); v.updatedAt = 2001 })
    const headB = notBusy(await syncIsolated(env, b)).newRevisionId!
    await edit(c, (v) => { v.entries.push(mkEntry('c1', { order: 2 })); v.updatedAt = 2002 })
    const headC = notBusy(await syncIsolated(env, c)).newRevisionId!
    const ra = notBusy(await sync(a))
    expect(ra.action).toBe('merged')
    const graph = await env.loadGraph()
    const mr = graph.nodes.get(ra.newRevisionId!)!
    expect(mr.parents).toEqual([headB, headC].sort())
    const v = await a.readVault()
    expect(v.entries.map((e) => e.uuid).sort()).toEqual(['b1', 'c1', 'e1'])
    await drain([a, b, c])
    expect(await converged([a, b, c])).toBe(true)
  })

  it('(c) 分叉头（本地脏 + 远端不相关分支）：产生 MR，不丢任一方改动', async () => {
    const { peers } = await setupPeers(mkVault([mkEntry('e1')]), ['a', 'b'])
    const [a, b] = peers as [SyncPeer, SyncPeer]
    await edit(a, (v) => { v.entries.push(mkEntry('a1', { order: 1 })); v.updatedAt = 2001 })
    await edit(b, (v) => { v.entries.push(mkEntry('b1', { order: 2 })); v.updatedAt = 2002 })
    expect(notBusy(await sync(b)).action).toBe('uploaded')
    const ra = notBusy(await sync(a))
    expect(ra.action).toBe('merged')
    expect(ra.newRevisionId).toBeDefined()
    const v = await a.readVault()
    expect(v.entries.map((e) => e.uuid).sort()).toEqual(['a1', 'b1', 'e1'])
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
  })
})

describe('G-05 criss-cross：两个 LCA 的虚拟基合成', () => {
  it('两端并行各自合并同一对祖先：LCA={A1,B1}，虚拟基合成结果与最终收敛内容一致', { timeout: 30_000 }, async () => {
    const base = mkVault([mkEntry('e1', { note: '1' }), mkEntry('e2', { note: '2', order: 1 })])
    const { env, peers } = await setupPeers(base, ['a', 'b'])
    const [a, b] = peers as [SyncPeer, SyncPeer]

    await edit(a, (v) => { findEntry(v, 'e1').note = 'A1'; v.updatedAt = 2001 })
    const headA1 = notBusy(await sync(a)).newRevisionId!
    await edit(b, (v) => { findEntry(v, 'e2').note = 'B1'; v.updatedAt = 2002 })
    const headB1 = notBusy(await syncIsolated(env, b)).newRevisionId!

    // 并发合并：barrier 让双方都在 ref PUT 前完成读 refs 与合并修订生成
    const barrier = env.server.control.barrier({
      match: { method: 'PUT', path: new RegExp(`/refs/dev-[ab]\\.json$`) },
      count: 2,
    })
    const [ra, rb] = await Promise.all([sync(a), sync(b)])
    barrier.dispose()
    const rA = notBusy(ra)
    const rB = notBusy(rb)
    expect(rA.action).toBe('merged')
    expect(rB.action).toBe('merged')
    const x = rA.newRevisionId!
    const y = rB.newRevisionId!
    expect(x).not.toBe(y)

    const graph = await env.loadGraph()
    const dx = graph.nodes.get(x)!
    const dy = graph.nodes.get(y)!
    expect(dx.parents).toEqual([headA1, headB1].sort())
    expect(dy.parents).toEqual([headA1, headB1].sort())

    // 两个 LCA：A1 与 B1
    const rg = new RevisionGraph(graph.nodes.values())
    const lcas = rg.lowestCommonAncestors(x, y)
    expect(lcas).toEqual([headA1, headB1].sort())
    // 虚拟基合成 + 三方合并 = 最终规范结果
    const virtualBase = synthesizeBaseSnapshot(rg, lcas)
    expect(virtualBase).not.toBeNull()
    const expected = mergeState(virtualBase, docToSnapshot(dx), docToSnapshot(dy)).snapshot

    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    const snap = await convergenceSnapshot(a)
    expect(snap.vault).toBe(canonicalJson(stripVaultRev(expected.vault)))
    expect(snap.meta).toBe(canonicalMeta(expected))
    const v = await a.readVault()
    expect(findEntry(v, 'e1').note).toBe('A1')
    expect(findEntry(v, 'e2').note).toBe('B1')
    await assertAllInvariants({ instances: [a, b], server: env.server })
  })
})

describe('G-06 criss-cross + 第三端修改/标签/删除：不同排空顺序结果一致', () => {
  async function runScenario(order: number[]): Promise<{ vault: string; meta: string }> {
    const base = mkVault(
      [mkEntry('e1', { note: '1' }), mkEntry('e2', { note: '2', order: 1 }), mkEntry('e3', { note: '3', order: 2 }), mkEntry('z1', { order: 3 })],
      [mkTag('t0', 'Zero')],
    )
    const { env, peers } = await setupPeers(base, ['a', 'b', 'c'])
    const [a, b, c] = peers as [SyncPeer, SyncPeer, SyncPeer]

    await edit(a, (v) => { findEntry(v, 'e1').note = 'A1'; v.updatedAt = 2001 })
    notBusy(await sync(a))
    await edit(b, (v) => { findEntry(v, 'e2').note = 'B1'; v.updatedAt = 2002 })
    notBusy(await syncIsolated(env, b))
    const barrier = env.server.control.barrier({
      match: { method: 'PUT', path: new RegExp(`/refs/dev-[ab]\\.json$`) },
      count: 2,
    })
    const [ra, rb] = await Promise.all([sync(a), sync(b)])
    barrier.dispose()
    expect(notBusy(ra).action).toBe('merged')
    expect(notBusy(rb).action).toBe('merged')

    // 第三端在基线快照上修改/加标签/删除
    await edit(c, (v) => {
      findEntry(v, 'e3').note = 'C1'
      v.tags.push(mkTag('t3', 'Three'))
      findEntry(v, 'e3').tagIds = ['t3']
      v.entries = v.entries.filter((e) => e.uuid !== 'z1')
      v.updatedAt = 2003
    })
    const ordered = order.map((i) => peers[i]!)
    for (let round = 0; round < 8; round++) {
      let all = true
      for (const p of ordered) {
        const r = notBusy(await sync(p))
        if (r.action !== 'in-sync') all = false
      }
      if (all) break
    }
    expect(await converged([a, b, c])).toBe(true)
    const v = await a.readVault()
    expect(findEntry(v, 'e1').note).toBe('A1')
    expect(findEntry(v, 'e2').note).toBe('B1')
    expect(findEntry(v, 'e3').note).toBe('C1')
    expect(v.entries.some((e) => e.uuid === 'z1')).toBe(false)
    expect(v.tags.map((t) => t.id).sort()).toEqual(['t0', 't3'])
    const state = await a.readState()
    expect(state.workingMeta.tombstones.map((t) => `${t.kind}:${t.id}`)).toContain('entry:z1')
    // 重复多轮稳定：无新增修订、零写
    const graph1 = await env.loadGraph()
    const mark = env.server.mark()
    for (let round = 0; round < 2; round++) {
      for (const p of [a, b, c]) expect(notBusy(await sync(p)).action).toBe('in-sync')
    }
    expectZeroWrite(env.server, mark)
    const graph2 = await env.loadGraph()
    expect(graph2.nodes.size).toBe(graph1.nodes.size)
    await assertAllInvariants({ instances: [a, b, c], server: env.server, verifyZeroWrite: true })
    const snap = await convergenceSnapshot(a)
    return { vault: snap.vault, meta: snap.meta }
  }

  it('排空顺序 A→B→C 与 C→B→A 得到相同规范化 vault/meta（含墓碑/stamps/冲突）', { timeout: 90_000 }, async () => {
    const s1 = await runScenario([0, 1, 2])
    const s2 = await runScenario([2, 1, 0])
    expect(s2.vault).toBe(s1.vault)
    expect(s2.meta).toBe(s1.meta)
  })
})

describe('G-07 历史截断/缺失祖先：降级合并不失败、墓碑生效、内容不丢', () => {
  it('删除中间祖先使 base 降级为 null：远端修改保留、冲突可追溯，排除后稳定', { timeout: 30_000 }, async () => {
    const base = mkVault([mkEntry('x1', { note: 'x0' }), mkEntry('y1', { note: 'y0', order: 1 })])
    const { env, peers } = await setupPeers(base, ['a', 'b'])
    const [a, b] = peers as [SyncPeer, SyncPeer]

    await edit(b, (v) => { findEntry(v, 'y1').note = 'B-y1'; v.updatedAt = 2001 })
    const b1 = notBusy(await sync(b)).newRevisionId!
    await edit(b, (v) => { findEntry(v, 'y1').note = 'B-y2'; v.updatedAt = 2002 })
    notBusy(await sync(b))
    // 人为删除中间祖先 B1（等价于历史清理截断 B 头父链）
    env.server.deleteObject(`${env.root}/revisions/${b1}.rev`)

    await edit(a, (v) => { findEntry(v, 'y1').note = 'A-y'; v.entries = v.entries.filter((e) => e.uuid !== 'x1'); v.updatedAt = 2003 })
    const ra = notBusy(await sync(a))
    expect(ra.action).toBe('merged')
    const graph = await env.loadGraph({ strict: false })
    const mr = graph.nodes.get(ra.newRevisionId!)!
    expect(mr.parents).toHaveLength(2)
    const v = await a.readVault()
    // 删除生效（x1 不在 vault，墓碑存在），B 的最终修改胜出（stamp 更大），A 的修改保留在冲突记录
    expect(v.entries.some((e) => e.uuid === 'x1')).toBe(false)
    expect(findEntry(v, 'y1').note).toBe('B-y2')
    const meta = (await a.readState()).workingMeta
    expect(meta.tombstones.map((t) => `${t.kind}:${t.id}`)).toContain('entry:x1')
    expect(meta.conflicts.some((c) => c.targetId === 'y1' && c.field === 'note')).toBe(true)
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    // 重复同步稳定零写
    const mark = env.server.mark()
    expect((await sync(a)).action).toBe('in-sync')
    expect((await sync(b)).action).toBe('in-sync')
    expectZeroWrite(env.server, mark)
    // 缺失父在手工删除/窗口 0 边界下允许
    await assertAllInvariants({
      instances: [a, b],
      server: env.server,
      allowMissingParents: true,
      historyWindow: 0,
    })
  })
})

describe('G-08 孤儿修订不被当作远端头；窗口外可清、窗口内保留', () => {
  it('无 ref 可达的孤儿不参与合并；清理删除窗口外旧孤儿与损坏孤儿，窗口内孤儿保留', { timeout: 30_000 }, async () => {
    const env = await makeEnv()
    const headVault = mkVault([mkEntry('base')])
    const docs: RevisionDoc[] = []
    for (let i = 0; i < 5; i++) {
      docs.push(makeDoc(`g08-r${i + 1}`, i === 0 ? [] : [`g08-r${i}`], i + 1, i + 1, 'dev-seed', headVault))
    }
    for (const d of docs) {
      env.server.seedObject(`${env.root}/revisions/${d.id}.rev`, await encodeRawDoc(d, env.password))
    }
    const oldOrphan = makeDoc('g08-orphan-old', [], 1, 1, 'dev-orphan', mkVault([mkEntry('orphan-old')]))
    const winOrphan = makeDoc('g08-orphan-win', [], 4, 4, 'dev-orphan', mkVault([mkEntry('orphan-win')]))
    env.server.seedObject(`${env.root}/revisions/g08-orphan-old.rev`, await encodeRawDoc(oldOrphan, env.password))
    env.server.seedObject(`${env.root}/revisions/g08-orphan-win.rev`, await encodeRawDoc(winOrphan, env.password))
    env.server.seedObject(`${env.root}/revisions/g08-bad.rev`, new Uint8Array([1, 2, 3]))
    env.server.seedObject(`${env.root}/refs/dev-seed.json`, new TextEncoder().encode(JSON.stringify({ format: 1, head: 'g08-r5', updatedAt: 1 })))

    const p = env.addPeer('p')
    // 首次同步：只从 ref 头 BFS，孤儿内容不进入 vault；损坏孤儿不阻断同步
    const r1 = notBusy(await p.sync({ historyWindow: 2 }))
    expect(['downloaded', 'merged']).toContain(r1.action)
    const v = await p.readVault()
    expect(v.entries.map((e) => e.uuid)).toEqual(['base'])
    expect(v.entries.some((e) => e.uuid === 'orphan-old' || e.uuid === 'orphan-win')).toBe(false)
    // GC（headGen=5, window=2 → 保护阈值 3）：gen1 旧孤儿删除，gen4 窗口内孤儿保留；
    // 损坏孤儿首次 GC 只登记不删（避免误删其他设备在途半成品），下一轮确认仍不可解才删除
    expect(env.server.readObject(`${env.root}/revisions/g08-orphan-old.rev`)).toBeNull()
    expect(env.server.readObject(`${env.root}/revisions/g08-bad.rev`)).not.toBeNull()
    expect(r1.state.gcUndecodableSeen).toEqual(['g08-bad'])
    expect(env.server.readObject(`${env.root}/revisions/g08-orphan-win.rev`)).not.toBeNull()
    expect(env.server.readObject(`${env.root}/revisions/g08-r5.rev`)).not.toBeNull()
    // 再次同步：窗口内孤儿命中缓存不再 GET；坏孤儿经二次确认删除，登记清空
    const mark = env.server.mark()
    expect(notBusy(await p.sync({ historyWindow: 2 })).action).toBe('in-sync')
    expect(env.server.since(mark).some((e) => e.method === 'GET' && e.path.includes('g08-orphan-win'))).toBe(false)
    expect(env.server.readObject(`${env.root}/revisions/g08-bad.rev`)).toBeNull()
    expect(env.server.since(mark).filter((e) => e.method === 'DELETE').map((e) => e.path)).toEqual([
      `${env.root}/revisions/g08-bad.rev`,
    ])
    expect((await p.readState()).gcUndecodableSeen).toEqual([])
    // 第三次同步稳态零写
    const markZero = env.server.mark()
    expect(notBusy(await p.sync({ historyWindow: 2 })).action).toBe('in-sync')
    expectZeroWrite(env.server, markZero)
    expect(env.server.readObject(`${env.root}/revisions/g08-orphan-win.rev`)).not.toBeNull()
  })
})

describe('G-10 图缓存/祖先视图新鲜度', () => {
  it('新修订立即可见为祖先；外部删除已缓存修订后再次同步不报错/不误删；list 隐藏本端 ref 时清理跳过', { timeout: 30_000 }, async () => {
    const base = mkVault([mkEntry('o', { note: '0' })])
    const { env, peers } = await setupPeers(base, ['a', 'b'])
    const [a, b] = peers as [SyncPeer, SyncPeer]

    await edit(a, (v) => { findEntry(v, 'o').note = 'r1'; v.updatedAt = 2001 })
    const r1 = notBusy(await sync(a)).newRevisionId!
    expect((await sync(b)).action).toBe('downloaded')
    await edit(a, (v) => { findEntry(v, 'o').note = 'r2'; v.updatedAt = 2002 })
    const r2 = notBusy(await sync(a)).newRevisionId!
    expect((await sync(b)).action).toBe('downloaded')
    // B 本地提交的父指针立即指向最新已知头 r2（无陈旧祖先视图）
    await edit(b, (v) => { findEntry(v, 'o').note = 'b3'; v.updatedAt = 2003 })
    const rb = notBusy(await sync(b))
    const graph = await env.loadGraph()
    expect(graph.nodes.get(rb.newRevisionId!)!.parents).toEqual([r2])
    expect(graph.isAncestor(r1, r2)).toBe(true)

    // 推进若干代后触发一次小窗口清理，随后外部删除旧修订（模拟他人清理）再次同步不报错、不误删
    for (let i = 0; i < 4; i++) {
      await edit(a, (v) => { findEntry(v, 'o').note = `a-extra-${i}`; v.updatedAt = 3000 + i })
      await sync(a)
      await sync(b)
    }
    await drain([a, b])
    const graphBefore = await env.loadGraph()
    const someOld = graphBefore.nodes.get(r1)!
    expect(someOld).toBeDefined()
    env.server.deleteObject(`${env.root}/revisions/${r1}.rev`)
    // list 暂时看不到本端 ref：清理跳过不误删
    env.server.control.hideFromList(`${env.root}/refs/${a.deviceId}.json`, 1)
    const mark = env.server.mark()
    expect(notBusy(await sync(a, { historyWindow: 2 })).action).toBe('in-sync')
    expect(env.server.since(mark).filter((e) => e.method === 'DELETE')).toEqual([])
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    // 可见后正常清理完成（可能删除窗口外旧修订，但绝不报错/不触碰已缺失对象），随后稳态零写
    expect(notBusy(await sync(a, { historyWindow: 2 })).action).toBe('in-sync')
    expect(notBusy(await sync(b, { historyWindow: 2 })).action).toBe('in-sync')
    expect(notBusy(await sync(a, { historyWindow: 2 })).action).toBe('in-sync')
    expect(notBusy(await sync(b, { historyWindow: 2 })).action).toBe('in-sync')
    const mark2 = env.server.mark()
    expect(notBusy(await sync(a, { historyWindow: 2 })).action).toBe('in-sync')
    expect(notBusy(await sync(b, { historyWindow: 2 })).action).toBe('in-sync')
    expectZeroWrite(env.server, mark2)
  })
})

describe('G-11 恶意/损坏图：自父、互指环、重复父、缺失父、超深链', () => {
  it('自父修订被拒绝：有界终止、零云端写、本地状态/vault 不变、坏对象不删除', { timeout: 30_000 }, async () => {
    const env = await makeEnv()
    const bad = makeDoc('bad-self', ['bad-self'], 1, 1, 'dev-x', mkVault([mkEntry('bad-self-entry')]))
    const badPath = `${env.root}/revisions/bad-self.rev`
    env.server.seedObject(badPath, await encodeRawDoc(bad, env.password))
    env.server.seedObject(
      `${env.root}/refs/dev-x.json`,
      new TextEncoder().encode(JSON.stringify({ format: 1, head: 'bad-self', updatedAt: 1 })),
    )
    const p = env.addPeer('p')
    const mark = env.server.mark()
    await expect(sync(p)).rejects.toThrow(/修订/)
    expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
    expect((await p.readState()).localHead).toBeNull()
    expect((await p.readVault()).entries).toEqual([])
    expect(env.server.readObject(badPath)).not.toBeNull()
  })

  it('重复父修订被拒绝：零云端写、本地不变、坏对象保留', { timeout: 30_000 }, async () => {
    const env = await makeEnv()
    const base = makeDoc('dup-parent', [], 1, 1, 'dev-x', mkVault([mkEntry('dup')]))
    env.server.seedObject(`${env.root}/revisions/dup-parent.rev`, await encodeRawDoc(base, env.password))
    const bad = makeDoc('bad-dup', ['dup-parent', 'dup-parent'], 2, 2, 'dev-x', mkVault([mkEntry('dup2')]))
    const badPath = `${env.root}/revisions/bad-dup.rev`
    env.server.seedObject(badPath, await encodeRawDoc(bad, env.password))
    env.server.seedObject(
      `${env.root}/refs/dev-x.json`,
      new TextEncoder().encode(JSON.stringify({ format: 1, head: 'bad-dup', updatedAt: 1 })),
    )
    const p = env.addPeer('p')
    const mark = env.server.mark()
    await expect(sync(p)).rejects.toThrow(/修订/)
    expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
    expect((await p.readState()).localHead).toBeNull()
    expect(env.server.readObject(badPath)).not.toBeNull()
  })

  it('互指环 ref 头被有界忽略并告警：不写入本地图、不挂死；合法分支正常合并', { timeout: 30_000 }, async () => {
    const base = mkVault([mkEntry('valid-entry')])
    const { env, peers } = await setupPeers(base, ['a'])
    const a = peers[0]!
    const cycA = makeDoc('cyc-a', ['cyc-b'], 2, 2, 'dev-cycle', mkVault([mkEntry('cycle-entry-a')]))
    const cycB = makeDoc('cyc-b', ['cyc-a'], 2, 2, 'dev-cycle', mkVault([mkEntry('cycle-entry-b')]))
    env.server.seedObject(`${env.root}/revisions/cyc-a.rev`, await encodeRawDoc(cycA, env.password))
    env.server.seedObject(`${env.root}/revisions/cyc-b.rev`, await encodeRawDoc(cycB, env.password))
    env.server.seedObject(
      `${env.root}/refs/dev-cycle.json`,
      new TextEncoder().encode(JSON.stringify({ format: 1, head: 'cyc-a', updatedAt: 1 })),
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const mark = env.server.mark()
    const p = env.addPeer('p')
    const res = notBusy(await sync(p))
    // 合法分支 root 被采纳；环分支被忽略且告警可观测
    expect(['downloaded', 'merged']).toContain(res.action)
    expect((await p.readVault()).entries.map((e) => e.uuid)).toEqual(['valid-entry'])
    expect(warn.mock.calls.map((c) => c.map(String).join(' ')).some((m) => m.includes('环'))).toBe(true)
    // 环修订对象未被 DELETE 或改写
    expect(env.server.since(mark).filter((e) => e.method === 'DELETE')).toEqual([])
    expect(env.server.readObject(`${env.root}/revisions/cyc-a.rev`)).not.toBeNull()
    expect(env.server.readObject(`${env.root}/revisions/cyc-b.rev`)).not.toBeNull()
    // 环修订不被写入本地图/状态
    const state = await p.readState()
    expect(JSON.stringify(state)).not.toContain('cycle-entry')
    await drain([a, p])
    expect(await converged([a, p])).toBe(true)
  })

  it('缺失父修订按截断降级接受：合并/快进有界完成并收敛', { timeout: 30_000 }, async () => {
    const env = await makeEnv()
    const doc = makeDoc('missing-parent-doc', ['ghost-parent'], 2, 2, 'dev-x', mkVault([mkEntry('mp-entry')]))
    env.server.seedObject(`${env.root}/revisions/missing-parent-doc.rev`, await encodeRawDoc(doc, env.password))
    env.server.seedObject(
      `${env.root}/refs/dev-x.json`,
      new TextEncoder().encode(JSON.stringify({ format: 1, head: 'missing-parent-doc', updatedAt: 1 })),
    )
    const p = env.addPeer('p')
    const res = notBusy(await sync(p))
    expect(res.action).toBe('downloaded')
    expect((await p.readVault()).entries.map((e) => e.uuid)).toEqual(['mp-entry'])
    expect((await p.readState()).localHead).toBe('missing-parent-doc')
    await assertAllInvariants({
      instances: [p],
      server: env.server,
      allowMissingParents: true,
      historyWindow: 0,
    })
  })

  it('超深父链（>1000）迭代遍历不栈溢出：可正常快进并得到最终内容', { timeout: 60_000 }, async () => {
    const env = await makeEnv()
    const depth = 1005
    const vault = mkVault([mkEntry('deep-entry')])
    let prev: string | null = null
    for (let i = 0; i < depth; i++) {
      const id = `deep-${String(i).padStart(4, '0')}`
      const doc = makeDoc(id, prev === null ? [] : [prev], i + 1, i + 1, 'dev-deep', vault)
      env.server.seedObject(`${env.root}/revisions/${id}.rev`, await encodeRawDoc(doc, env.password))
      prev = id
    }
    env.server.seedObject(
      `${env.root}/refs/dev-deep.json`,
      new TextEncoder().encode(JSON.stringify({ format: 1, head: prev!, updatedAt: 1 })),
    )
    const p = env.addPeer('p')
    const res = notBusy(await sync(p))
    expect(res.action).toBe('downloaded')
    expect((await p.readState()).localHead).toBe(prev)
    expect((await p.readVault()).entries.map((e) => e.uuid)).toEqual(['deep-entry'])
    expectNoViolations(env.server)
  })
})

describe('G-11/M7 环 ref 头纳入 GC 保护（小窗口暴露）', () => {
  it('环 ref 头不作为合并输入但引擎清理不将其当垃圾删除；窗口外旧历史仍正常回收', { timeout: 30_000 }, async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(mkVault([mkEntry('base', { note: '0' })]))
    const rootId = notBusy(await sync(a)).newRevisionId!
    for (let i = 1; i <= 5; i++) {
      await edit(a, (v) => { findEntry(v, 'base').note = `r${i}`; v.updatedAt = 2000 + i })
      notBusy(await sync(a))
    }
    // 恶意/损坏的互指环修订（generation=1，远低于 headGen-window 保护阈值，若无保护会被当垃圾删除）
    const cycA = makeDoc('m7-cyc-a', ['m7-cyc-b'], 1, 1, 'dev-cycle', mkVault([mkEntry('cycle-a')]))
    const cycB = makeDoc('m7-cyc-b', ['m7-cyc-a'], 1, 1, 'dev-cycle', mkVault([mkEntry('cycle-b')]))
    env.server.seedObject(`${env.root}/revisions/m7-cyc-a.rev`, await encodeRawDoc(cycA, env.password))
    env.server.seedObject(`${env.root}/revisions/m7-cyc-b.rev`, await encodeRawDoc(cycB, env.password))
    env.server.seedObject(
      `${env.root}/refs/dev-cycle.json`,
      new TextEncoder().encode(JSON.stringify({ format: 1, head: 'm7-cyc-a', updatedAt: 1 })),
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // 小窗口 2 触发真实 GC（headGen=6，保护阈值 4）：根修订 gen1 回收，证明清理已运行
    const res = notBusy(await sync(a, { historyWindow: 2 }))
    expect(res.action).toBe('in-sync')
    expect(env.server.readObject(`${env.root}/revisions/${rootId}.rev`)).toBeNull()
    expect(warn.mock.calls.map((c) => c.map(String).join(' ')).some((m) => m.includes('环'))).toBe(true)
    // 环 ref 头及其环内祖先被 GC 保护，不被删除
    expect(env.server.readObject(`${env.root}/revisions/m7-cyc-a.rev`)).not.toBeNull()
    expect(env.server.readObject(`${env.root}/revisions/m7-cyc-b.rev`)).not.toBeNull()
    // 环内容未进入本地 vault；再次同步仍保留且零写
    const vault = await a.readVault()
    expect(vault.entries.some((e) => e.uuid === 'cycle-a' || e.uuid === 'cycle-b')).toBe(false)
    const mark = env.server.mark()
    expect(notBusy(await sync(a, { historyWindow: 2 })).action).toBe('in-sync')
    expectZeroWrite(env.server, mark)
    expect(env.server.readObject(`${env.root}/revisions/m7-cyc-a.rev`)).not.toBeNull()
    expect(env.server.readObject(`${env.root}/revisions/m7-cyc-b.rev`)).not.toBeNull()
  })
})
