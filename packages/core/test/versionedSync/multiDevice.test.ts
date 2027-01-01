// packages/core/test/versionedSync/multiDevice.test.ts
// Task 7：多端、离线与同步顺序 D-01..D-07（3 实例真实 HTTP）。
import { afterEach, describe, expect, it } from 'vitest'
import type { OtpEntry, Tag, Vault } from '../../src/model'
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
import { expectZeroWrite } from './helpers/webdavAssertions'
import { assertAllInvariants, type InvariantOptions } from './helpers/invariants'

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

async function setupPeers(
  base: Vault,
  names: readonly string[],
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

/** 独立发布一个本地头：本次 list refs 暂时隐藏其他 peer 的 ref，使本端只看到自己的旧头（不合并他人）。 */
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

describe('D-01 三方离线改不同条目/字段', () => {
  it('A→B→C 同步并排空：三方收敛、全部改动存在、无 RC、墓碑一致', { timeout: 30_000 }, async () => {
    const base = mkVault([
      mkEntry('e1', { note: '1' }),
      mkEntry('e2', { note: '2', order: 1 }),
      mkEntry('e3', { note: '3', order: 2 }),
    ])
    const { env, peers } = await setupPeers(base, ['a', 'b', 'c'])
    const [a, b, c] = peers as [SyncPeer, SyncPeer, SyncPeer]
    await edit(a, (v) => { findEntry(v, 'e1').note = 'A'; v.entries.push(mkEntry('na', { order: 10 })); v.updatedAt = 2001 })
    await edit(b, (v) => { findEntry(v, 'e2').note = 'B'; v.entries.push(mkEntry('nb', { order: 11 })); v.updatedAt = 2002 })
    await edit(c, (v) => { findEntry(v, 'e3').note = 'C'; v.entries.push(mkEntry('nc', { order: 12 })); v.updatedAt = 2003 })
    await sync(a)
    await sync(b)
    await sync(c)
    await drain([a, b, c])
    expect(await converged([a, b, c])).toBe(true)
    await inv(env, peers)
    for (const p of peers) {
      const v = await p.readVault()
      expect(findEntry(v, 'e1').note).toBe('A')
      expect(findEntry(v, 'e2').note).toBe('B')
      expect(findEntry(v, 'e3').note).toBe('C')
      expect(v.entries.map((e) => e.uuid)).toEqual(
        expect.arrayContaining(['na', 'nb', 'nc']),
      )
      const meta = (await p.readState()).workingMeta
      expect(meta.conflicts).toEqual([])
      expect(meta.tombstones).toEqual([])
    }
    const mark = env.server.mark()
    await drain([a, b, c])
    expectZeroWrite(env.server, mark)
  })
})

describe('D-02 三方含冲突/删改/标签：同步顺序无关且三方收敛', () => {
  it('顺序 A→B→C、C→B→A、三端并发 barrier：规范化 vault/meta/冲突完全一致', { timeout: 90_000 }, async () => {
    const base = mkVault(
      [mkEntry('x1', { note: 'x-base' }), mkEntry('y1', { label: 'y-base', order: 1 }), mkEntry('z1', { order: 2 })],
      [mkTag('t0', 'Zero')],
    )
    const editA = (v: Vault): void => {
      findEntry(v, 'y1').label = 'y-from-a'
      findEntry(v, 'z1').note = 'A-z'
      v.tags.push(mkTag('tA', 'TA'))
      findEntry(v, 'z1').tagIds = ['tA']
      v.entries.push(mkEntry('a1', { order: 10 }))
      v.updatedAt = 2001
    }
    const editB = (v: Vault): void => {
      findEntry(v, 'y1').label = 'y-from-b'
      const x = findEntry(v, 'x1')
      x.note = 'x-from-b'
      x.updatedAt = 2002
      v.entries.push(mkEntry('b1', { order: 11 }))
      v.updatedAt = 2002
    }
    const editC = (v: Vault): void => {
      v.entries = v.entries.filter((e) => e.uuid !== 'x1')
      v.tags.push(mkTag('tC', 'TC'))
      v.entries.push(mkEntry('c1', { order: 12, tagIds: ['tC'] }))
      v.updatedAt = 2003
    }

    const snapshots: Array<{ vault: string; meta: string }> = []
    const runSequential = async (first: 'a' | 'c'): Promise<void> => {
      const { env, peers } = await setupPeers(base, ['a', 'b', 'c'])
      const [a, b, c] = peers as [SyncPeer, SyncPeer, SyncPeer]
      await edit(a, editA)
      await edit(b, editB)
      await edit(c, editC)
      if (first === 'a') {
        await sync(a)
        await sync(b)
        await sync(c)
      } else {
        await sync(c)
        await sync(b)
        await sync(a)
      }
      await drain([a, b, c])
      expect(await converged([a, b, c])).toBe(true)
      const va = await a.readVault()
      expect(findEntry(va, 'y1').label).toBe('y-from-b')
      expect(findEntry(va, 'x1').note).toBe('x-from-b')
      expect(va.entries.some((e) => e.uuid === 'x1')).toBe(true)
      for (const id of ['a1', 'b1', 'c1']) expect(va.entries.some((e) => e.uuid === id)).toBe(true)
      expect(va.tags.map((t) => t.id).sort()).toEqual(['t0', 'tA', 'tC'])
      const meta = (await a.readState()).workingMeta
      expect(meta.tombstones).toEqual([])
      // Y.label 冲突 + X present 删改冲突
      expect(meta.conflicts.map((rc) => `${rc.kind}:${rc.targetId}:${rc.field}`).sort()).toEqual([
        'entry:x1:present',
        'entry:y1:label',
      ])
      expectNoConditional(env)
      const snap = await convergenceSnapshot(a)
      snapshots.push({ vault: snap.vault, meta: snap.meta })
    }
    await runSequential('a')
    await runSequential('c')

    // 并发：第一轮 barrier(afterRead) 确保三端都在本地提交前读到旧 refs → 各自独立发布头；
    // 第二轮 barrier(afterRead) 让三端同时读到三头并各自合并出等价合并修订，再排空去重
    {
      const { env, peers } = await setupPeers(base, ['a', 'b', 'c'])
      const [a, b, c] = peers as [SyncPeer, SyncPeer, SyncPeer]
      await edit(a, editA)
      await edit(b, editB)
      await edit(c, editC)
      const barrier1 = env.server.control.barrier({
        match: { method: 'PROPFIND', path: /\/refs$/ },
        count: 3,
        phase: 'afterRead',
      })
      const round1 = await Promise.all([sync(a), sync(b), sync(c)])
      barrier1.dispose()
      expect(round1.every((r) => r.action === 'uploaded')).toBe(true)
      const barrier2 = env.server.control.barrier({
        match: { method: 'PROPFIND', path: /\/refs$/ },
        count: 3,
        phase: 'afterRead',
      })
      const round2 = await Promise.all([sync(a), sync(b), sync(c)])
      barrier2.dispose()
      expect(round2.every((r) => r.action === 'merged')).toBe(true)
      await drain([a, b, c])
      expect(await converged([a, b, c])).toBe(true)
      await inv(env, peers)
      const snap = await convergenceSnapshot(a)
      snapshots.push({ vault: snap.vault, meta: snap.meta })
    }
    expect(snapshots[1]).toEqual(snapshots[0])
    expect(snapshots[2]).toEqual(snapshots[0])
  })
})

function expectNoConditional(env: SyncEnv): void {
  for (const e of env.server.log) expect(e.conditionalHeaders).toBeNull()
}

describe('D-03 三方并发改同字段为不同值（logicalTime 依次不同）', () => {
  it('胜者取全序最大 stamp，其余两个值均可从 RC 追溯，三方/多顺序结果一致', { timeout: 30_000 }, async () => {
    const base = mkVault([
      mkEntry('x1', { note: 'base' }),
      mkEntry('ua'),
      mkEntry('ub', { order: 1 }),
      mkEntry('uc', { order: 2 }),
    ])

    const run = async (first: 'a' | 'b' | 'c'): Promise<{ vault: string; meta: string }> => {
      const { env, peers } = await setupPeers(base, ['a', 'b', 'c'])
      const [a, b, c] = peers as [SyncPeer, SyncPeer, SyncPeer]
      // 私有链把各端头逻辑时钟分别推高：A→A1(LT2)，B→B2(LT3)，C→C3(LT4)
      await edit(a, (v) => { findEntry(v, 'ua').note = 'a1'; v.updatedAt = 2001 })
      await syncIsolated(env, a)
      await edit(b, (v) => { findEntry(v, 'ub').note = 'b1'; v.updatedAt = 2001 })
      await syncIsolated(env, b)
      await edit(b, (v) => { findEntry(v, 'ub').note = 'b2'; v.updatedAt = 2002 })
      await syncIsolated(env, b)
      await edit(c, (v) => { findEntry(v, 'uc').note = 'c1'; v.updatedAt = 2001 })
      await syncIsolated(env, c)
      await edit(c, (v) => { findEntry(v, 'uc').note = 'c2'; v.updatedAt = 2002 })
      await syncIsolated(env, c)
      await edit(c, (v) => { findEntry(v, 'uc').note = 'c3'; v.updatedAt = 2003 })
      await syncIsolated(env, c)

      // 各端再改 X.note：stamp 依次 (LT3,dev-a) / (LT4,dev-b) / (LT5,dev-c)，基线均为 R 的 'base'
      await edit(a, (v) => { findEntry(v, 'x1').note = 'vA'; v.updatedAt = 2010 })
      await syncIsolated(env, a)
      await edit(b, (v) => { findEntry(v, 'x1').note = 'vB'; v.updatedAt = 2020 })
      await syncIsolated(env, b)
      await edit(c, (v) => { findEntry(v, 'x1').note = 'vC'; v.updatedAt = 2030 })
      await syncIsolated(env, c)

      // 三端头均已发布；按指定顺序开始正常同步并排空
      const order = { a, b, c }
      for (const key of ['a', 'b', 'c'] as const) await sync(order[key])
      await sync(order[first])
      await drain([a, b, c])
      expect(await converged([a, b, c])).toBe(true)

      for (const p of peers) {
        const v = await p.readVault()
        expect(findEntry(v, 'x1').note).toBe('vC')
        const meta = (await p.readState()).workingMeta
        const xNoteConflicts = meta.conflicts.filter((rc) => rc.targetId === 'x1' && rc.field === 'note')
        expect(xNoteConflicts.length).toBeGreaterThanOrEqual(2)
        const traceable = new Set<string>(['vC'])
        for (const rc of xNoteConflicts) {
          for (const side of rc.sides) {
            if (typeof side.value === 'string') traceable.add(side.value)
          }
        }
        expect([...traceable].sort()).toEqual(['vA', 'vB', 'vC'])
        // 每个 RC 的胜者戳为双方 stamp 全序较大者
        for (const rc of xNoteConflicts) {
          const winnerSide = rc.sides[rc.winner]!
          const loserSide = rc.sides[1 - rc.winner]!
          expect(
            winnerSide.stamp.logicalTime > loserSide.stamp.logicalTime ||
              (winnerSide.stamp.logicalTime === loserSide.stamp.logicalTime &&
                winnerSide.stamp.deviceId > loserSide.stamp.deviceId),
          ).toBe(true)
        }
      }
      const snap = await convergenceSnapshot(a)
      return { vault: snap.vault, meta: snap.meta }
    }

    const byA = await run('a')
    const byB = await run('b')
    const byC = await run('c')
    // 三端头已同时发布，无论谁先正常同步都合并同一组头（按 id 排序折叠）→ 结果一致
    expect(byB).toEqual(byA)
    expect(byC).toEqual(byA)
  })
})

describe('D-04 长离线双端多轮编辑 + 冲突解决传播', () => {
  it('交替同步至稳定：所有操作有归宿、冲突确定性、解决状态同步到对端', async () => {
    const base = mkVault(
      [mkEntry('a'), mkEntry('b', { order: 1 }), mkEntry('c', { order: 2 }), mkEntry('d', { order: 3 })],
      [mkTag('t1', 'Work')],
    )
    const { env, peers } = await setupPeers(base, ['a', 'b'])
    const [a, b] = peers as [SyncPeer, SyncPeer]
    await edit(a, (v) => {
      findEntry(v, 'a').note = 'A-a'
      findEntry(v, 'b').note = 'A-b'
      v.entries = v.entries.filter((e) => e.uuid !== 'c')
      v.tags.find((t) => t.id === 't1')!.name = 'Work-A'
      v.tags.push(mkTag('tA', 'TagA'))
      v.entries.push(mkEntry('nA', { order: 10, tagIds: ['tA'] }))
      v.updatedAt = 2001
    })
    await edit(b, (v) => {
      findEntry(v, 'a').label = 'B-a'
      findEntry(v, 'b').note = 'B-b'
      findEntry(v, 'd').secret = 'B-secret'
      v.tags.find((t) => t.id === 't1')!.name = 'Work-B'
      v.entries.push(mkEntry('nB', { order: 11 }))
      v.updatedAt = 2002
    })
    // 交替同步直到稳定
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    const va = await a.readVault()
    expect(findEntry(va, 'a').note).toBe('A-a')
    expect(findEntry(va, 'a').label).toBe('B-a')
    expect(findEntry(va, 'b').note).toBe('B-b') // dev-b > dev-a
    expect(findEntry(va, 'd').secret).toBe('B-secret')
    expect(va.entries.some((e) => e.uuid === 'c')).toBe(false)
    expect(va.entries.map((e) => e.uuid)).toEqual(expect.arrayContaining(['nA', 'nB']))
    expect(va.tags.find((t) => t.id === 't1')!.name).toBe('Work-B')
    expect(va.tags.some((t) => t.id === 'tA')).toBe(true)
    const meta = (await a.readState()).workingMeta
    expect(meta.tombstones).toEqual([
      { kind: 'entry', id: 'c', stamp: { logicalTime: 2, deviceId: a.deviceId } },
    ])
    expect(meta.conflicts.map((rc) => `${rc.kind}:${rc.targetId}:${rc.field}`).sort()).toEqual([
      'entry:b:note',
      'tag:t1:name',
    ])

    // A 仅标记 b.note 冲突为已解决（元数据提交），同步后 B 看到已解决
    const noteConflict = meta.conflicts.find((rc) => rc.targetId === 'b' && rc.field === 'note')!
    expect(noteConflict.sides.map((s) => s.value)).toEqual(['A-b', 'B-b'])
    const resolvedStamp = { logicalTime: 20, deviceId: a.deviceId }
    await a.editState((s) => {
      s.workingMeta.conflicts = s.workingMeta.conflicts.map((rc) =>
        rc.id === noteConflict.id ? { ...rc, resolved: true, resolvedStamp } : rc,
      )
    })
    await sync(a)
    await sync(b)
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    for (const p of [a, b]) {
      const rc = (await p.readState()).workingMeta.conflicts.find((c) => c.id === noteConflict.id)!
      expect(rc.resolved).toBe(true)
      expect(rc.resolvedStamp).toEqual(resolvedStamp)
    }
    const mark = env.server.mark()
    await drain([a, b])
    expectZeroWrite(env.server, mark)
  })
})

describe('D-05 离线批量编辑以单修订发布且不丢对端改动', () => {
  it('A 离线增 3/改 2/删 2 一次同步发布单修订与墓碑；B 的本地未发布改动保留', { timeout: 30_000 }, async () => {
    const entries: OtpEntry[] = []
    for (let i = 1; i <= 7; i++) entries.push(mkEntry(`e${i}`, { order: i }))
    const base = mkVault(entries)
    const { env, peers } = await setupPeers(base, ['a', 'b'])
    const [a, b] = peers as [SyncPeer, SyncPeer]
    await edit(a, (v) => {
      findEntry(v, 'e1').note = 'A-e1'
      findEntry(v, 'e2').note = 'A-e2'
      v.entries.push(mkEntry('n1', { order: 20 }), mkEntry('n2', { order: 21 }), mkEntry('n3', { order: 22 }))
      v.entries = v.entries.filter((e) => e.uuid !== 'e3' && e.uuid !== 'e4')
      v.updatedAt = 2001
    })
    await edit(b, (v) => {
      findEntry(v, 'e5').note = 'B-e5'
      v.entries.push(mkEntry('b1', { order: 23 }))
      v.updatedAt = 2002
    })
    const ra = await sync(a)
    expect(ra.action).toBe('uploaded')
    if (ra.action === 'busy') throw new Error('unexpected busy')
    const offRevId = ra.newRevisionId!
    // 该修订包含 A 的全部离线改动与墓碑，父为基线 R
    const graphMid = await env.loadGraph()
    const offDoc = graphMid.nodes.get(offRevId)!
    expect(offDoc.parents).toHaveLength(1)
    expect(offDoc.deviceId).toBe(a.deviceId)
    expect(offDoc.tombstones.map((t) => t.id).sort()).toEqual(['e3', 'e4'])
    expect(offDoc.vault.entries.map((e) => e.uuid).sort()).toEqual(
      ['e1', 'e2', 'e5', 'e6', 'e7', 'n1', 'n2', 'n3'],
    )
    expect(findEntry(offDoc.vault, 'e1').note).toBe('A-e1')
    expect(findEntry(offDoc.vault, 'e2').note).toBe('A-e2')

    await sync(b)
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    await inv(env, peers)
    for (const p of [a, b]) {
      const v = await p.readVault()
      expect(findEntry(v, 'e1').note).toBe('A-e1')
      expect(findEntry(v, 'e2').note).toBe('A-e2')
      expect(findEntry(v, 'e5').note).toBe('B-e5')
      expect(findEntry(v, 'e6').secret).toBe('JBSWY3DPEHPK3PXP')
      expect(v.entries.some((e) => e.uuid === 'e3' || e.uuid === 'e4')).toBe(false)
      expect(v.entries.map((e) => e.uuid)).toEqual(
        expect.arrayContaining(['n1', 'n2', 'n3', 'b1']),
      )
      expect((await p.readState()).workingMeta.tombstones.map((t) => t.id).sort()).toEqual(['e3', 'e4'])
    }
  })
})

describe('D-06 三端各自新头时仅同步 A：合并修订父集与代数正确', () => {
  it('A 生成 parents=[A旧头,B头,C头] 的 MR；generation/logicalTime 正确，随后排空收敛', { timeout: 30_000 }, async () => {
    const base = mkVault([mkEntry('base')])
    const { env, peers } = await setupPeers(base, ['a', 'b', 'c'])
    const [a, b, c] = peers as [SyncPeer, SyncPeer, SyncPeer]
    const rootId = (await a.readState()).localHead!

    await edit(b, (v) => { v.entries.push(mkEntry('b1', { order: 1 })); v.updatedAt = 2001 })
    await syncIsolated(env, b)
    const headB = (await b.readState()).localHead!
    await edit(c, (v) => { v.entries.push(mkEntry('c1', { order: 2 })); v.updatedAt = 2002 })
    await syncIsolated(env, c)
    const headC = (await c.readState()).localHead!

    await edit(a, (v) => { v.entries.push(mkEntry('a1', { order: 3 })); v.updatedAt = 2003 })
    const ra = await sync(a)
    expect(ra.action).toBe('merged')
    if (ra.action === 'busy') throw new Error('unexpected busy')
    const mrId = ra.newRevisionId!
    const graph = await env.loadGraph()
    const mr = graph.nodes.get(mrId)!
    const headA = mr.parents.find((id) => id !== headB && id !== headC)!
    expect(headA).not.toBe(rootId)
    expect(mr.parents).toEqual([headA, headB, headC].sort())
    expect(new Set(mr.parents).size).toBe(3)
    expect(mr.deviceId).toBe(a.deviceId)
    const parents = mr.parents.map((id) => graph.nodes.get(id)!)
    expect(mr.generation).toBe(Math.max(...parents.map((d) => d.generation)) + 1)
    expect(mr.generation).toBe(3)
    expect(mr.logicalTime).toBe(Math.max(...parents.map((d) => d.logicalTime)) + 1)
    expect(mr.logicalTime).toBe(3)
    // 每个父修订都已存在于 refs 来源（B/C 的 ref 仍指向各自头）
    expect(graph.refs.get(b.deviceId)?.head).toBe(headB)
    expect(graph.refs.get(c.deviceId)?.head).toBe(headC)

    await drain([a, b, c])
    expect(await converged([a, b, c])).toBe(true)
    await inv(env, peers)
    for (const p of peers) {
      const v = await p.readVault()
      expect(v.entries.map((e) => e.uuid).sort()).toEqual(['a1', 'b1', 'base', 'c1'])
      expect((await p.readState()).workingMeta.conflicts).toEqual([])
    }
  })
})

describe('D-07 历史清理后缺失祖先：降级合并不失败、墓碑生效、内容不丢', () => {
  it('A 落后且共享父链被删：base 降级为 null 的合并仍保留改动并传播删除，重复同步稳定', { timeout: 30_000 }, async () => {
    const base = mkVault([
      mkEntry('x1', { label: 'x' }),
      mkEntry('y1', { note: 'y' }),
      mkEntry('z1', { order: 2 }),
    ])
    const { env, peers } = await setupPeers(base, ['a', 'b'])
    const [a, b] = peers as [SyncPeer, SyncPeer]
    const rootId = (await a.readState()).localHead!

    // B 连续三轮推进：删除 z1、改 y1.note、改 x1.label
    await edit(b, (v) => { v.entries = v.entries.filter((e) => e.uuid !== 'z1'); v.updatedAt = 2001 })
    const r1 = await sync(b)
    if (r1.action === 'busy') throw new Error('unexpected busy')
    const b1 = r1.newRevisionId!
    await edit(b, (v) => { findEntry(v, 'y1').note = 'B-y'; v.updatedAt = 2002 })
    const r2 = await sync(b)
    if (r2.action === 'busy') throw new Error('unexpected busy')
    const b2 = r2.newRevisionId!
    await edit(b, (v) => { findEntry(v, 'x1').label = 'B-x'; v.updatedAt = 2003 })
    const r3 = await sync(b)
    if (r3.action === 'busy') throw new Error('unexpected busy')
    expect(r3.newRevisionId).toBeDefined()
    // 人为清理中间祖先（B1、B2），使 B 当前头到 R 的父链截断
    env.server.deleteObject(`${env.root}/revisions/${b1}.rev`)
    env.server.deleteObject(`${env.root}/revisions/${b2}.rev`)

    // A 离线基于 R 修改 y1.note 并新增 w1
    await edit(a, (v) => {
      findEntry(v, 'y1').note = 'A-y'
      v.entries.push(mkEntry('w1', { order: 3 }))
      v.updatedAt = 2004
    })
    const ra = await sync(a)
    expect(ra.action).toBe('merged')
    if (ra.action === 'busy') throw new Error('unexpected busy')
    expect(ra.applied).toBe(true)
    expect(ra.newRevisionId).toBeDefined()
    expect(ra.state.localHead).not.toBe(rootId)

    const va = await a.readVault()
    // 墓碑生效：A 本地未删 z1，但降级合并按 B 的墓碑删除
    expect(va.entries.some((e) => e.uuid === 'z1')).toBe(false)
    // A 新增保留；y1 冲突按 stamp 胜者 (B 更高 logicalTime)
    expect(va.entries.some((e) => e.uuid === 'w1')).toBe(true)
    expect(findEntry(va, 'x1').label).toBe('B-x')
    expect(findEntry(va, 'y1').note).toBe('B-y')
    const meta = (await a.readState()).workingMeta
    expect(meta.tombstones).toEqual([
      { kind: 'entry', id: 'z1', stamp: { logicalTime: 2, deviceId: b.deviceId } },
    ])
    const yConflict = meta.conflicts.find((rc) => rc.targetId === 'y1' && rc.field === 'note')!
    expect(yConflict.base).toBeNull() // 降级合并标志
    expect(yConflict.sides.map((s) => s.value)).toEqual(['A-y', 'B-y'])
    expect(yConflict.winner).toBe(1)
    expect(meta.conflicts.some((rc) => rc.targetId === 'z1' && rc.field === 'present')).toBe(true)

    await sync(b)
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    await inv(env, peers, { allowMissingParents: true, historyWindow: 0 })
    for (const p of [a, b]) {
      const v = await p.readVault()
      expect(v.entries.map((e) => e.uuid).sort()).toEqual(['w1', 'x1', 'y1'])
      expect(findEntry(v, 'y1').note).toBe('B-y')
    }
    const mark = env.server.mark()
    await drain([a, b])
    expectZeroWrite(env.server, mark)
  })
})

describe('补充：新空实例首次同步并入多个独立远端头（无本地头）', () => {
  it('localHead=null 三方分支合并：临时节点 id 避让已存在修订，创建合并修订并可排空收敛', { timeout: 30_000 }, async () => {
    const base = mkVault([mkEntry('base')])
    const { env, peers } = await setupPeers(base, ['a', 'b', 'c'])
    const [a, b, c] = peers as [SyncPeer, SyncPeer, SyncPeer]
    await edit(a, (v) => { v.entries.push(mkEntry('x1', { order: 1 })); v.updatedAt = 2001 })
    // 令 A 的本地提交修订 id 恰为 pending-merge-0，迫使新实例 fold 时临时节点避让
    await syncIsolated(env, a, { newId: () => 'pending-merge-0' })
    await edit(b, (v) => { v.entries.push(mkEntry('x2', { order: 2 })); v.updatedAt = 2002 })
    await syncIsolated(env, b)
    await edit(c, (v) => { v.entries.push(mkEntry('x3', { order: 3 })); v.updatedAt = 2003 })
    await syncIsolated(env, c)
    const headA = (await a.readState()).localHead!
    const headB = (await b.readState()).localHead!
    const headC = (await c.readState()).localHead!
    expect(headA).toBe('pending-merge-0')

    // 新空实例 e：无本地头、三个分叉远端头 → fold 合并（1 个临时节点）后创建新合并修订
    const e = env.addPeer('e')
    const re = await sync(e)
    expect(re.action).toBe('merged')
    if (re.action === 'busy') throw new Error('unexpected busy')
    expect(re.applied).toBe(true)
    const mrId = re.newRevisionId!
    expect(mrId).toBeDefined()
    expect(mrId).not.toBe('pending-merge-0')
    const graph = await env.loadGraph()
    const mr = graph.nodes.get(mrId)!
    expect(mr.parents).toEqual([headA, headB, headC].sort())
    expect(mr.parents).toHaveLength(3)
    expect(mr.generation).toBe(3)
    expect(mr.logicalTime).toBe(3)
    expect((await e.readVault()).entries.map((en) => en.uuid).sort()).toEqual(['base', 'x1', 'x2', 'x3'])
    expect((await e.readState()).workingMeta.conflicts).toEqual([])

    await drain([a, b, c, e])
    expect(await converged([a, b, c, e])).toBe(true)
    await inv(env, peers)
    for (const p of [a, b, c, e]) {
      expect((await p.readState()).localHead).toBe(mrId)
      expect((await p.readVault()).entries.map((en) => en.uuid).sort()).toEqual(['base', 'x1', 'x2', 'x3'])
    }
  })
})
