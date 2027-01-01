// packages/core/test/versionedSync/concurrency.test.ts
// Task 7：并发与请求交错 E-01..E-06、E-08，等价合并提交去重 G-09。
import { afterEach, describe, expect, it } from 'vitest'
import type { OtpEntry, Tag, Vault } from '../../src/model'
import { makeConflictIdSync } from '../../src/sync/versioned/stamps'
import { docToSnapshot } from '../../src/sync/versioned/mergeState'
import { canonicalJson } from '../../src/cloud/canonical'
import { canonicalMeta, stripVaultRev } from '../../src/sync/versioned/stamps'
import type { RevisionDoc } from '../../src/sync/versioned/types'
import { assertAllInvariants, type InvariantOptions } from './helpers/invariants'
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
import {
  expectNoConditionalHeaders,
  expectNoViolations,
  expectRevisionImmutable,
  expectZeroWrite,
  putCounts,
} from './helpers/webdavAssertions'

const envs: SyncEnv[] = []

afterEach(async () => {
  for (const env of envs.splice(0)) await env.close()
})

async function makeEnv(): Promise<SyncEnv> {
  const env = await createSyncEnv()
  envs.push(env)
  return env
}

async function inv(
  env: SyncEnv,
  peers: readonly SyncPeer[],
  opts: Omit<InvariantOptions, 'instances' | 'server'> = {},
): Promise<void> {
  await assertAllInvariants({ instances: peers, server: env.server, ...opts })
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

function mkVault(entries: OtpEntry[] = [], tags: Tag[] = []): Vault {
  return { version: 2, entries, tags, updatedAt: 1000 }
}

function findEntry(vault: Vault, uuid: string): OtpEntry {
  const found = vault.entries.find((e) => e.uuid === uuid)
  if (!found) throw new Error(`缺少条目 ${uuid}`)
  return found
}

function docContentKey(doc: RevisionDoc): string {
  const snap = docToSnapshot(doc)
  return `${canonicalJson(stripVaultRev(snap.vault))}\u0000${canonicalMeta(snap)}`
}

async function setupBase(
  base: Vault,
  names: readonly string[] = ['a', 'b'],
): Promise<{ env: SyncEnv; peers: SyncPeer[] }> {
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

function refsBarrier(env: SyncEnv, count: number, autoRelease = true) {
  return env.server.control.barrier({
    match: { method: 'PROPFIND', path: /\/refs$/ },
    count,
    autoRelease,
    phase: 'afterRead',
  })
}

/** 一轮并发同步：所有 peer 在 refs 列表读完（afterRead）后一起放行，保证读到同一快照后再提交/合并。 */
async function concurrentRound(env: SyncEnv, peers: readonly SyncPeer[]) {
  const barrier = refsBarrier(env, peers.length)
  const results = await Promise.all(peers.map((p) => sync(p)))
  barrier.dispose()
  return results
}

describe('E-01 并发无改动：零写收敛', () => {
  it('barrier 等两端都读完 refs：只读不写、最终收敛、无违规', { timeout: 30_000 }, async () => {
    const { env, peers } = await setupBase(mkVault([mkEntry('x1')]))
    const [a, b] = peers as [SyncPeer, SyncPeer]
    const barrier = refsBarrier(env, 2)
    const mark = env.server.mark()
    const results = await Promise.all([sync(a), sync(b)])
    expect(results.map((r) => r.action)).toEqual(['in-sync', 'in-sync'])
    expect(barrier.arrived).toBe(2)
    barrier.dispose()
    expectZeroWrite(env.server, mark)
    expect(env.server.since(mark).some((e) => e.method === 'GET' && e.path.includes('/revisions/'))).toBe(false)
    expectNoConditionalHeaders(env.server.log)
    expectNoViolations(env.server)
    const graph = await env.loadGraph()
    for (const [deviceId, ref] of graph.refs) {
      expect(graph.nodes.has(ref.head), `ref ${deviceId} 指向存在修订`).toBe(true)
    }
    expect(await converged([a, b])).toBe(true)
    await inv(env, peers)
  })
})

describe('E-02 并发各有本地修改：不丢改动、不覆盖、冲突确定', () => {
  for (const variant of ['entries', 'fields', 'same-field'] as const) {
    it(`变体 ${variant}：barrier 并发后收敛，无修订覆盖与条件头`, async () => {
      const base =
        variant === 'entries'
          ? mkVault([mkEntry('base')])
          : variant === 'fields'
            ? mkVault([mkEntry('x1', { note: 'old-note', issuer: 'old-issuer' })])
            : mkVault([mkEntry('x1', { label: 'base' })])
      const { env, peers } = await setupBase(base)
      const [a, b] = peers as [SyncPeer, SyncPeer]
      if (variant === 'entries') {
        await edit(a, (v) => { v.entries.push(mkEntry('a1', { order: 1 })); v.updatedAt = 2001 })
        await edit(b, (v) => { v.entries.push(mkEntry('b1', { order: 2 })); v.updatedAt = 2002 })
      } else if (variant === 'fields') {
        await edit(a, (v) => { findEntry(v, 'x1').note = 'A-note'; v.updatedAt = 2001 })
        await edit(b, (v) => { findEntry(v, 'x1').issuer = 'B-issuer'; v.updatedAt = 2002 })
      } else {
        await edit(a, (v) => { findEntry(v, 'x1').label = 'from-a'; v.updatedAt = 2001 })
        await edit(b, (v) => { findEntry(v, 'x1').label = 'from-b'; v.updatedAt = 2002 })
      }
      // 第一轮：双方都在本地提交前读到旧 refs → 各自独立发布本地头
      const round1 = await concurrentRound(env, [a, b])
      expect(round1.map((r) => r.action)).toEqual(['uploaded', 'uploaded'])
      // 第二轮：双方同时读到两个新头 → 基于同一头集合按 id 排序 fold，各自产出等价合并修订
      const round2 = await concurrentRound(env, [a, b])
      expect(round2.map((r) => r.action)).toEqual(['merged', 'merged'])
      await drain([a, b])
      expect(await converged([a, b])).toBe(true)
      const va = await a.readVault()
      if (variant === 'entries') {
        expect(va.entries.map((e) => e.uuid).sort()).toEqual(['a1', 'b1', 'base'])
        expect((await a.readState()).workingMeta.conflicts).toEqual([])
      } else if (variant === 'fields') {
        const x = findEntry(va, 'x1')
        expect(x.note).toBe('A-note')
        expect(x.issuer).toBe('B-issuer')
        expect((await a.readState()).workingMeta.conflicts).toEqual([])
      } else {
        expect(findEntry(va, 'x1').label).toBe('from-b')
        const conflicts = (await a.readState()).workingMeta.conflicts
        expect(conflicts).toHaveLength(1)
        expect(conflicts[0]!.sides.map((s) => s.value)).toEqual(['from-a', 'from-b'])
        expect(conflicts[0]!.winner).toBe(1)
      }
      // 不可变修订：每个 key 仅一次 PUT 且字节不变；无条件头/违规
      expectRevisionImmutable(env.server.log)
      expectNoConditionalHeaders(env.server.log)
      expectNoViolations(env.server)
      // ref 仅由所属设备写
      for (const e of env.server.log) {
        if (e.method === 'PUT' && /\/refs\/([^/]+)\.json$/.test(e.path)) {
          const device = /\/refs\/([^/]+)\.json$/.exec(e.path)![1]!
          expect(e.client).toBe(device === a.deviceId ? a.name : b.name)
        }
      }
      // 收敛后零写
      const mark = env.server.mark()
      await drain([a, b])
      expectZeroWrite(env.server, mark)
    })
  }
})

describe('E-03 串行对照 vs 确定性交错调度', () => {
  it('两组最终规范化结果一致，均无覆盖写', { timeout: 60_000 }, async () => {
    const base = mkVault([mkEntry('x1', { note: 'old', issuer: 'old' }), mkEntry('base', { order: 1 })])
    const editBoth = async (a: SyncPeer, b: SyncPeer): Promise<void> => {
      await edit(a, (v) => { findEntry(v, 'x1').note = 'A-note'; v.entries.push(mkEntry('a1', { order: 2 })); v.updatedAt = 2001 })
      await edit(b, (v) => { findEntry(v, 'x1').issuer = 'B-issuer'; v.entries.push(mkEntry('b1', { order: 3 })); v.updatedAt = 2002 })
    }

    // 对照组：完全串行 A 完成后 B
    const serial = await setupBase(base)
    const [sa, sb] = serial.peers as [SyncPeer, SyncPeer]
    await editBoth(sa, sb)
    await sync(sa)
    await sync(sb)
    await drain([sa, sb])
    expect(await converged([sa, sb])).toBe(true)
    await inv(serial.env, serial.peers)
    const serialSnap = await convergenceSnapshot(sa)
    expectRevisionImmutable(serial.env.server.log)

    // 实验组：确定性调度表挂起两端 refs PROPFIND，按 A 后 B 顺序放行
    const inter = await setupBase(base)
    const [ia, ib] = inter.peers as [SyncPeer, SyncPeer]
    await editBoth(ia, ib)
    const sched = inter.env.server.control.schedule([
      { match: { method: 'PROPFIND', path: /\/refs$/, client: 'a' } },
      { match: { method: 'PROPFIND', path: /\/refs$/, client: 'b' } },
    ])
    const pA = sync(ia)
    const pB = sync(ib)
    await sched.waitArrived()
    expect(sched.releaseNext()).toBe(true) // 先放行 A list
    await pA
    expect(sched.releaseNext()).toBe(true) // 再放行 B list
    await pB
    sched.dispose()
    await drain([ia, ib])
    expect(await converged([ia, ib])).toBe(true)
    await inv(inter.env, inter.peers)
    const interSnap = await convergenceSnapshot(ia)
    expect({ vault: interSnap.vault, meta: interSnap.meta }).toEqual({ vault: serialSnap.vault, meta: serialSnap.meta })
    expectRevisionImmutable(inter.env.server.log)
    expectNoViolations(inter.env.server)
  })
})

describe('E-04 list 延迟可见（各自看不到对端与自己的 ref）', () => {
  it('本轮各自发布不覆盖；解除后重新同步收敛且无 ref→missing', { timeout: 30_000 }, async () => {
    const { env, peers } = await setupBase(mkVault([mkEntry('base')]))
    const [a, b] = peers as [SyncPeer, SyncPeer]
    await edit(a, (v) => { v.entries.push(mkEntry('a1', { order: 1 })); v.updatedAt = 2001 })
    await edit(b, (v) => { v.entries.push(mkEntry('b1', { order: 2 })); v.updatedAt = 2002 })
    // list 对 refs 目录的两次 PROPFIND 都隐藏两端 ref（本轮 A/B 各 list 一次）
    env.server.control.hideFromList(`${env.root}/refs/${a.deviceId}.json`, 2)
    env.server.control.hideFromList(`${env.root}/refs/${b.deviceId}.json`, 2)
    const results = await Promise.all([sync(a), sync(b)])
    expect(results.map((r) => r.action)).toEqual(['uploaded', 'uploaded'])
    const roundPuts = putCounts(env.server.log, /\/revisions\//)
    expect(Object.keys(roundPuts)).toHaveLength(3) // base + H_A + H_B
    for (const n of Object.values(roundPuts)) expect(n).toBe(1)
    // 本轮各自只发布自己的本地提交修订（无合并修订）
    const graphRound = await env.loadGraph()
    expect(graphRound.nodes.size).toBe(3) // base + H_A + H_B
    for (const [deviceId, ref] of graphRound.refs) {
      expect(graphRound.nodes.has(ref.head), `${deviceId} ref 指向存在修订`).toBe(true)
    }
    // 下一轮解除隐藏后收敛
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    await inv(env, peers)
    expect((await a.readVault()).entries.map((e) => e.uuid).sort()).toEqual(['a1', 'b1', 'base'])
    const graphFinal = await env.loadGraph()
    for (const [deviceId, ref] of graphFinal.refs) {
      expect(graphFinal.nodes.has(ref.head), `${deviceId} ref 指向存在修订`).toBe(true)
    }
    expectRevisionImmutable(env.server.log)
    const mark = env.server.mark()
    await drain([a, b])
    expectZeroWrite(env.server, mark)
  })
})

describe('E-05 三端并发与等价去重（无合并提交风暴）', () => {
  it('三端并发同步两轮：收敛一致、修订数有界、无覆盖、收敛后零写', { timeout: 60_000 }, async () => {
    const { env, peers } = await setupBase(mkVault([mkEntry('base')]), ['a', 'b', 'c'])
    const [a, b, c] = peers as [SyncPeer, SyncPeer, SyncPeer]
    await edit(a, (v) => { v.entries.push(mkEntry('a1', { order: 1 })); v.updatedAt = 2001 })
    await edit(b, (v) => { v.entries.push(mkEntry('b1', { order: 2 })); v.updatedAt = 2002 })
    await edit(c, (v) => { v.entries.push(mkEntry('c1', { order: 3 })); v.updatedAt = 2003 })
    // 第一轮：三端在本地提交前读到同一旧快照 → 各自发布本地头
    const round1 = await concurrentRound(env, [a, b, c])
    expect(round1.every((r) => r.action === 'uploaded')).toBe(true)
    // 第二轮：三端同时读到 3 个新头 → 各自合并出等价合并修订
    const round2 = await concurrentRound(env, [a, b, c])
    expect(round2.every((r) => r.action === 'merged')).toBe(true)
    const mergeIds = round2.map((r) => (r.action === 'merged' ? r.newRevisionId! : ''))
    expect(mergeIds.every((id) => id !== '')).toBe(true)
    const expectedHead = [...mergeIds].sort()[0]!
    // 新空实例 D 面对 3 个等价合并头：本地无头 fold 创建临时节点后去重 adopt 最小 id，不新建修订
    const d = env.addPeer('d')
    const rd = await sync(d)
    expect(rd.action).toBe('merged')
    if (rd.action === 'busy') throw new Error('unexpected busy')
    expect(rd.applied).toBe(true)
    expect(rd.newRevisionId).toBeUndefined()
    expect(rd.state.localHead).toBe(expectedHead)
    const all = [a, b, c, d]
    await drain(all)
    expect(await converged(all)).toBe(true)
    await inv(env, all)
    const graph1 = await env.loadGraph()
    // root + 3 本地提交 + 3 等价合并修订 = 7；去重后不再增长
    expect(graph1.nodes.size).toBe(7)
    const headIds = await Promise.all(all.map(async (p) => (await p.readState()).localHead))
    expect(new Set(headIds)).toEqual(new Set([expectedHead]))
    expect(graph1.nodes.has(headIds[0]!)).toBe(true)
    // 再并发一轮 + 排空：修订数不变、无风暴、零写
    const mark = env.server.mark()
    const r2 = await concurrentRound(env, [a, b, c])
    expect(r2.every((r) => r.action === 'in-sync')).toBe(true)
    await drain(all)
    expectZeroWrite(env.server, mark)
    const graph2 = await env.loadGraph()
    expect(graph2.nodes.size).toBe(7)
    expect(putCounts(env.server.log, /\/revisions\//)).toEqual(
      Object.fromEntries([...graph1.nodes.keys()].map((id) => [`${env.root}/revisions/${id}.rev`, 1])),
    )
    expectRevisionImmutable(env.server.log)
    expectNoViolations(env.server)
    const v = await a.readVault()
    expect(v.entries.map((e) => e.uuid).sort()).toEqual(['a1', 'b1', 'base', 'c1'])
  })
})

describe('E-06 修订 PUT 后 ref PUT 前被挂起，对端完成同步推进头', () => {
  it('A 写 ref 不覆盖 B ref；放行后合并收敛，不丢改动、无 ref→missing', { timeout: 60_000 }, async () => {
    const { env, peers } = await setupBase(mkVault([mkEntry('base')]))
    const [a, b] = peers as [SyncPeer, SyncPeer]
    const rootId = (await a.readState()).localHead!
    await edit(a, (v) => { v.entries.push(mkEntry('a1', { order: 1 })); v.updatedAt = 2001 })
    await edit(b, (v) => { v.entries.push(mkEntry('b1', { order: 2 })); v.updatedAt = 2002 })

    const barrier = env.server.control.barrier({
      match: { method: 'PUT', path: `${env.root}/refs/${a.deviceId}.json`, client: 'a' },
      count: 1,
      autoRelease: false,
    })
    const pA = sync(a)
    await barrier.waitArrived()
    // A 已 PUT 修订但 ref 尚未提交：ref 仍指向旧头 R
    const refABefore = env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)
    expect(refABefore).not.toBeNull()
    expect(JSON.parse(new TextDecoder().decode(refABefore!)).head).toBe(rootId)
    // B 完整同步并推进头
    const rb = await sync(b)
    expect(rb.action).toBe('uploaded')
    if (rb.action === 'busy') throw new Error('unexpected busy')
    const headB = rb.newRevisionId!
    expect(JSON.parse(new TextDecoder().decode(env.server.readObject(`${env.root}/refs/${b.deviceId}.json`)!)).head).toBe(headB)

    barrier.releaseAll()
    const ra = await pA
    // 新顺序：A 在本地提交前已读完 refs（当时仅见旧头 R），放行后只发布自己的本地头
    expect(ra.action).toBe('uploaded')
    if (ra.action === 'busy') throw new Error('unexpected busy')
    const headA = ra.newRevisionId!
    expect(ra.state.localHead).toBe(headA)
    // B ref 未被 A 覆盖
    expect(JSON.parse(new TextDecoder().decode(env.server.readObject(`${env.root}/refs/${b.deviceId}.json`)!)).head).toBe(headB)
    barrier.dispose()

    const graphMid1 = await env.loadGraph()
    for (const [deviceId, ref] of graphMid1.refs) {
      expect(graphMid1.nodes.has(ref.head), `${deviceId} ref 指向存在修订`).toBe(true)
    }
    // 下一轮 A 读到 B 头并以 B 头为父合并收敛
    const ra2 = await sync(a)
    expect(ra2.action).toBe('merged')
    if (ra2.action === 'busy') throw new Error('unexpected busy')
    const mrA = ra2.newRevisionId!
    expect(mrA).toBeDefined()
    expect(ra2.state.localHead).toBe(mrA)
    expect(ra2.state.headDoc!.parents).toEqual([headA, headB].sort())
    expect(ra2.state.headDoc!.parents).toContain(headB)
    await sync(b)
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    await inv(env, [a, b])
    for (const p of [a, b]) {
      const v = await p.readVault()
      expect(v.entries.map((e) => e.uuid).sort()).toEqual(['a1', 'b1', 'base'])
    }
    // owner 约束：refs/<dev>.json 只由对应 client 写
    for (const e of env.server.log) {
      const m = /\/refs\/([^/]+)\.json$/.exec(e.path)
      if (e.method === 'PUT' && m) {
        expect(e.client).toBe(m[1] === a.deviceId ? 'a' : 'b')
      }
    }
    expectRevisionImmutable(env.server.log)
  })
})

describe('E-07 清理与并发读取竞态：B 读取旧修订期间 A 小窗口清理', () => {
  it('B GET 旧父修订被屏障挂起；A 清理不删当前 ref 头/窗口内修订；B 缺父降级合并不丢内容，收敛零违规', { timeout: 60_000 }, async () => {
    const base = mkVault([mkEntry('x1', { note: 'x0' }), mkEntry('y1', { note: 'y0', order: 1 })])
    const { env, peers } = await setupBase(base)
    const [a, b] = peers as [SyncPeer, SyncPeer]
    const rootId = (await a.readState()).localHead!
    const ids = [rootId]
    for (let i = 1; i <= 4; i++) {
      await edit(a, (v) => { findEntry(v, 'x1').note = `a${i}`; v.updatedAt = 2000 + i })
      const r = await sync(a)
      if (r.action === 'busy') throw new Error('unexpected busy')
      ids.push(r.newRevisionId!)
    }
    const [r0, r1, r2, r3, r4] = ids as [string, string, string, string, string]
    // B 停留在旧头 r0，离线修改 y1（本地提交将指向 r0）
    await edit(b, (v) => { findEntry(v, 'y1').note = 'B-edit'; v.updatedAt = 3001 })

    // 保护监测：当前 ref 头（A 的 r4 与 B 尚未更新的 r0）及窗口内修订（r2,r3,r4）不得被 DELETE
    const protectedIds = [r0, r2, r3, r4].map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    const unprotect = env.server.control.protectDeletes(
      { method: 'DELETE', path: new RegExp(`/revisions/(${protectedIds.join('|')})\\.rev$`) },
      'E-07 保护当前 ref 头与窗口内修订',
    )
    // B 在读取远端头父链时被挂起于窗口外旧修订 r1 的 GET（beforeRead：尚未读到对象）
    const barrier = env.server.control.barrier({
      match: { method: 'GET', path: `${env.root}/revisions/${r1}.rev`, client: 'b' },
      count: 1,
      autoRelease: false,
    })
    const pB = sync(b)
    await barrier.waitArrived()
    // A 以窗口 2 清理：r1（gen2 < headGen5-window2=3 且不可达）可删；r0 是 B 当前 ref 头必须保留
    const ra = await sync(a, { historyWindow: 2 })
    expect(ra.action).toBe('in-sync')
    expect(env.server.readObject(`${env.root}/revisions/${r1}.rev`)).toBeNull()
    for (const id of [r0, r2, r3, r4]) {
      expect(env.server.readObject(`${env.root}/revisions/${id}.rev`), `${id} 不得被清理删除`).not.toBeNull()
    }
    expect(env.server.violations, '清理违规删除受保护对象').toEqual([])

    // 放行 B：GET r1 返回 404 → 缺失中间父走降级合并（base=null）；不挂死、不丢任一方内容
    barrier.releaseAll()
    barrier.dispose()
    const rb = await pB
    expect(rb.action).not.toBe('busy')
    expect(['merged', 'downloaded', 'uploaded']).toContain(rb.action)
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    const v = await a.readVault()
    expect(findEntry(v, 'y1').note).toBe('B-edit')
    expect(findEntry(v, 'x1').note).toBe('a4')
    const meta = (await a.readState()).workingMeta
    // 缺失父走降级合并（base=null）：同 id 不同字段值必须留下可追溯的冲突记录，
    // 胜者按 stamp 全序选择，败者（B 侧原值 x0 / y0）不得被静默覆盖
    const xConflict = meta.conflicts.find((c) => c.kind === 'entry' && c.targetId === 'x1' && c.field === 'note')
    expect(xConflict, '降级合并应产生 x1.note 冲突').toBeDefined()
    expect(xConflict!.base, '降级合并冲突 base 应为 null').toBeNull()
    expect(xConflict!.sides.map((side) => side.value)).toEqual(['x0', 'a4'])
    expect(xConflict!.sides[xConflict!.winner]!.value).toBe('a4')
    const yConflict = meta.conflicts.find((c) => c.kind === 'entry' && c.targetId === 'y1' && c.field === 'note')
    expect(yConflict, '降级合并应产生 y1.note 冲突').toBeDefined()
    expect(yConflict!.base, '降级合并冲突 base 应为 null').toBeNull()
    expect(yConflict!.sides.map((side) => side.value)).toEqual(['y0', 'B-edit'])
    expect(yConflict!.sides[yConflict!.winner]!.value).toBe('B-edit')
    for (const c of meta.conflicts) expect(c.base, `冲突 ${c.targetId}.${c.field} base 应为 null`).toBeNull()
    expect(env.server.violations).toEqual([])
    unprotect()
    await assertAllInvariants({
      instances: [a, b],
      server: env.server,
      allowMissingParents: true,
      historyWindow: 2,
    })
  })
})

describe('E-08 两端独立产生同一碰撞 RC：并集去重与解决状态传播', () => {
  it('同一确定性 id 仅保留一条，resolved/resolvedStamp 合并后两端一致', { timeout: 60_000 }, async () => {
    const { env, peers } = await setupBase(mkVault([mkEntry('x1', { label: 'base' })]))
    const [a, b] = peers as [SyncPeer, SyncPeer]
    await edit(a, (v) => { findEntry(v, 'x1').label = 'from-a'; v.updatedAt = 2001 })
    await edit(b, (v) => { findEntry(v, 'x1').label = 'from-b'; v.updatedAt = 2002 })
    // 第一轮各自独立发布本地头；第二轮双方同时读到两头并各自合并出同一冲突的合并修订
    const round1 = await concurrentRound(env, [a, b])
    expect(round1.map((r) => r.action)).toEqual(['uploaded', 'uploaded'])
    const round2 = await concurrentRound(env, [a, b])
    expect(round2.map((r) => r.action)).toEqual(['merged', 'merged'])
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    await inv(env, [a, b])

    const expectedId = makeConflictIdSync('entry', 'x1', 'label', [
      { logicalTime: 2, deviceId: a.deviceId },
      { logicalTime: 2, deviceId: b.deviceId },
    ])
    for (const p of [a, b]) {
      const conflicts = (await p.readState()).workingMeta.conflicts
      expect(conflicts).toHaveLength(1)
      const rc = conflicts[0]!
      expect(rc.id).toBe(expectedId)
      expect(rc.sides).toEqual([
        { value: 'from-a', stamp: { logicalTime: 2, deviceId: a.deviceId } },
        { value: 'from-b', stamp: { logicalTime: 2, deviceId: b.deviceId } },
      ])
      expect(rc.winner).toBe(1)
      expect(rc.resolved).toBe(false)
      expect(rc.resolvedStamp).toBeNull()
    }
    // 两个合并修订都已生成且含同一 RC（各自独立产生），去重后只留一条内容等价头
    const graph = await env.loadGraph()
    const mergeDocs = [...graph.nodes.values()].filter((d) => d.parents.length === 2)
    expect(mergeDocs.length).toBeGreaterThanOrEqual(2)
    for (const d of mergeDocs) {
      expect(d.conflicts.map((c) => c.id)).toEqual([expectedId])
    }

    // A 仅标记 resolved + resolvedStamp（不改字段值），同步后 B 看到同一记录已解决
    const resolvedStamp = { logicalTime: 9, deviceId: a.deviceId }
    await a.editState((s) => {
      s.workingMeta.conflicts = s.workingMeta.conflicts.map((rc) => ({
        ...rc,
        resolved: true,
        resolvedStamp,
      }))
    })
    const ra = await sync(a)
    expect(ra.action).toBe('uploaded')
    if (ra.action === 'busy') throw new Error('unexpected busy')
    await sync(b)
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    for (const p of [a, b]) {
      const conflicts = (await p.readState()).workingMeta.conflicts
      expect(conflicts).toHaveLength(1)
      expect(conflicts[0]).toMatchObject({
        id: expectedId,
        resolved: true,
        resolvedStamp,
        winner: 1,
      })
      expect(conflicts[0]!.sides).toEqual([
        { value: 'from-a', stamp: { logicalTime: 2, deviceId: a.deviceId } },
        { value: 'from-b', stamp: { logicalTime: 2, deviceId: b.deviceId } },
      ])
    }
  })
})

describe('三端并发同字段冲突：头集合按 id 排序 fold，三方 RC 集合完全一致', () => {
  it('两轮并发后三端各自合并同一组 3 个头，冲突集合逐字相等且三个值均可追溯', { timeout: 20_000 }, async () => {
    const { env, peers } = await setupBase(mkVault([mkEntry('x1', { label: 'base' })]), ['a', 'b', 'c'])
    const [a, b, c] = peers as [SyncPeer, SyncPeer, SyncPeer]
    await edit(a, (v) => { findEntry(v, 'x1').label = 'from-a'; v.updatedAt = 2001 })
    await edit(b, (v) => { findEntry(v, 'x1').label = 'from-b'; v.updatedAt = 2002 })
    await edit(c, (v) => { findEntry(v, 'x1').label = 'from-c'; v.updatedAt = 2003 })
    const round1 = await concurrentRound(env, [a, b, c])
    expect(round1.map((r) => r.action)).toEqual(['uploaded', 'uploaded', 'uploaded'])
    const round2 = await concurrentRound(env, [a, b, c])
    expect(round2.map((r) => r.action)).toEqual(['merged', 'merged', 'merged'])
    const states = await Promise.all(peers.map((p) => p.readState()))
    const metas = states.map((st) => canonicalMeta(st.workingMeta))
    // 三方各自独立合并同一组头（按修订 id 排序 fold）得到完全相同的 RC 集合
    expect(new Set(metas).size).toBe(1)
    for (const st of states) {
      const vault = st.headDoc!.vault
      expect(findEntry(vault, 'x1').label).toBe('from-c') // 全序最大 stamp (LT2, dev-c)
      const conflicts = st.workingMeta.conflicts
      expect(conflicts.map((rc) => `${rc.kind}:${rc.targetId}:${rc.field}`)).toEqual([
        'entry:x1:label',
        'entry:x1:label',
      ])
      const values = new Set<string>(['from-c'])
      for (const rc of conflicts) {
        expect(rc.kind).toBe('entry')
        expect(rc.targetId).toBe('x1')
        expect(rc.field).toBe('label')
        expect(rc.base).toBe('base')
        for (const side of rc.sides) if (typeof side.value === 'string') values.add(side.value)
      }
      expect([...values].sort()).toEqual(['from-a', 'from-b', 'from-c'])
    }
    // 排空后仍保持同一 RC 集合与内容
    await drain([a, b, c])
    expect(await converged([a, b, c])).toBe(true)
    const metasAfter = await Promise.all(peers.map(async (p) => canonicalMeta((await p.readState()).workingMeta)))
    expect(new Set(metasAfter).size).toBe(1)
    expect(metasAfter[0]).toBe(metas[0])
  })
})

describe('G-09 等价合并提交去重与修订数有界', () => {
  it('两端基于同一组头各自合并出等价 MR：去重到最小 id，修订数不增长', { timeout: 20_000 }, async () => {
    const { env, peers } = await setupBase(mkVault([mkEntry('base')]))
    const [a, b] = peers as [SyncPeer, SyncPeer]
    await edit(a, (v) => { v.entries.push(mkEntry('a1', { order: 1 })); v.updatedAt = 2001 })
    await edit(b, (v) => { v.entries.push(mkEntry('b1', { order: 2 })); v.updatedAt = 2002 })
    const round1 = await concurrentRound(env, [a, b])
    expect(round1.map((r) => r.action)).toEqual(['uploaded', 'uploaded'])
    const round2 = await concurrentRound(env, [a, b])
    expect(round2.map((r) => r.action)).toEqual(['merged', 'merged'])
    const ma = (round2[0] as { newRevisionId?: string }).newRevisionId!
    const mb = (round2[1] as { newRevisionId?: string }).newRevisionId!
    expect(ma).not.toBe(mb)
    const graph1 = await env.loadGraph()
    const docA = graph1.nodes.get(ma)!
    const docB = graph1.nodes.get(mb)!
    expect(docContentKey(docA)).toBe(docContentKey(docB))
    const expectedHead = ma < mb ? ma : mb
    expect(graph1.nodes.size).toBe(5) // R + H_A + H_B + M_A + M_B

    // 排空：两端各自发现等价头 → 指向 id 最小者，不自造新修订
    await sync(a)
    await sync(b)
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    for (const p of [a, b]) {
      expect((await p.readState()).localHead).toBe(expectedHead)
      expect(graph1.nodes.has(expectedHead)).toBe(true)
    }
    const graph2 = await env.loadGraph()
    expect(graph2.nodes.size).toBe(5)
    expect(graph2.refs.get(a.deviceId)?.head).toBe(expectedHead)
    expect(graph2.refs.get(b.deviceId)?.head).toBe(expectedHead)

    // 重复 2 轮同步：不新增修订、零写
    const mark = env.server.mark()
    for (let i = 0; i < 2; i++) await drain([a, b])
    expectZeroWrite(env.server, mark)
    const graph3 = await env.loadGraph()
    expect(graph3.nodes.size).toBe(5)
    expectRevisionImmutable(env.server.log)
  })

  it('新空实例面对两个等价合并头：一次性合并去重并应用（applied true），不新建修订', { timeout: 20_000 }, async () => {
    const { env, peers } = await setupBase(mkVault([mkEntry('base')]))
    const [a, b] = peers as [SyncPeer, SyncPeer]
    await edit(a, (v) => { v.entries.push(mkEntry('a1', { order: 1 })); v.updatedAt = 2001 })
    await edit(b, (v) => { v.entries.push(mkEntry('b1', { order: 2 })); v.updatedAt = 2002 })
    await concurrentRound(env, [a, b])
    const round2 = await concurrentRound(env, [a, b])
    expect(round2.map((r) => r.action)).toEqual(['merged', 'merged'])
    const ma = (round2[0] as { newRevisionId?: string }).newRevisionId!
    const mb = (round2[1] as { newRevisionId?: string }).newRevisionId!
    const expectedHead = ma < mb ? ma : mb
    const revCountBefore = (await env.loadGraph()).nodes.size

    // 新空实例 C 首次同步：localHead=null，多远端等价头 → 合并 fold 后 adopt 最小 id，应用 vault
    const c = env.addPeer('c')
    const rc = await sync(c)
    expect(rc.action).toBe('merged')
    if (rc.action === 'busy') throw new Error('unexpected busy')
    expect(rc.applied).toBe(true)
    expect(rc.newRevisionId).toBeUndefined()
    expect(rc.state.localHead).toBe(expectedHead)
    const vc = await c.readVault()
    expect(vc.entries.map((e) => e.uuid).sort()).toEqual(['a1', 'b1', 'base'])
    const graphC = await env.loadGraph()
    expect(graphC.nodes.size).toBe(revCountBefore)
    expect(graphC.refs.get(c.deviceId)?.head).toBe(expectedHead)
    // 下一轮零写（A/B 尚未同步去重前，C 仍可能再次 adopt 最小头但零云写、不新建修订）
    const mark = env.server.mark()
    const rc2 = await sync(c)
    expect(rc2.action).toBe('merged')
    if (rc2.action !== 'busy') {
      expect(rc2.applied).toBe(false)
      expect(rc2.newRevisionId).toBeUndefined()
      expect(rc2.state.localHead).toBe(expectedHead)
    }
    expectZeroWrite(env.server, mark)
  })
})

describe('合并元数据变更（vault 不变）：applied false 且不调用 applyVaultJson', () => {
  it('两端各自 meta-only 解决不同冲突：合并出新修订但 vault 相等时不落地写 vault', { timeout: 20_000 }, async () => {
    const { env, peers } = await setupBase(
      mkVault([mkEntry('x1', { label: 'base' }), mkEntry('y1', { label: 'base', order: 1 })]),
    )
    const [a, b] = peers as [SyncPeer, SyncPeer]
    await edit(a, (v) => {
      findEntry(v, 'x1').label = 'from-a'
      findEntry(v, 'y1').label = 'from-a'
      v.updatedAt = 2001
    })
    await edit(b, (v) => {
      findEntry(v, 'x1').label = 'from-b'
      findEntry(v, 'y1').label = 'from-b'
      v.updatedAt = 2002
    })
    await concurrentRound(env, [a, b])
    await concurrentRound(env, [a, b])
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    const conflicts = (await a.readState()).workingMeta.conflicts
    expect(conflicts).toHaveLength(2)
    const rcX = conflicts.find((rc) => rc.targetId === 'x1')!
    const rcY = conflicts.find((rc) => rc.targetId === 'y1')!

    // A 仅解决 x1 冲突；B 仅解决 y1 冲突（vault 不变，meta 不同）
    const stampA = { logicalTime: 10, deviceId: a.deviceId }
    const stampB = { logicalTime: 11, deviceId: b.deviceId }
    await a.editState((s) => {
      s.workingMeta.conflicts = s.workingMeta.conflicts.map((rc) =>
        rc.id === rcX.id ? { ...rc, resolved: true, resolvedStamp: stampA } : rc,
      )
    })
    await b.editState((s) => {
      s.workingMeta.conflicts = s.workingMeta.conflicts.map((rc) =>
        rc.id === rcY.id ? { ...rc, resolved: true, resolvedStamp: stampB } : rc,
      )
    })
    await sync(a) // A 先发布 meta-only 修订
    let applyCalls = 0
    const rb = await b.sync({
      applyVaultJson: async (json) => {
        applyCalls++
        await b.writeVaultJson(json)
      },
    })
    expect(rb.action).toBe('merged')
    if (rb.action === 'busy') throw new Error('unexpected busy')
    expect(rb.applied).toBe(false)
    expect(applyCalls).toBe(0)
    expect(rb.newRevisionId).toBeDefined() // 合并结果不同于两端任一本地提交 → 新建合并修订
    const merged = rb.state.workingMeta.conflicts
    expect(merged.find((rc) => rc.id === rcX.id)).toMatchObject({ resolved: true, resolvedStamp: stampA })
    expect(merged.find((rc) => rc.id === rcY.id)).toMatchObject({ resolved: true, resolvedStamp: stampB })

    // A 快进到 B 的合并头：vault 相同也不调用 apply
    let applyCallsA = 0
    const rA = await a.sync({
      applyVaultJson: async (json) => {
        applyCallsA++
        await a.writeVaultJson(json)
      },
    })
    expect(rA.action).toBe('downloaded')
    if (rA.action !== 'busy') expect(rA.applied).toBe(false)
    expect(applyCallsA).toBe(0)
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
  })
})
