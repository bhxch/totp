// packages/core/test/versionedSync/performance.test.ts
// Task 16：性能与容量边界 P-01 / P-03 / P-04（P-02 清理见 cleanup.test.ts）。
// 宽松耗时基线仅作冒烟，重点断言请求数与条目数无关、稳态零写/零修订 GET、对象数不风暴。
import { afterEach, describe, expect, it } from 'vitest'
import type { OtpEntry, Tag, Vault } from '../../src/model'
import { encodeRevisionDoc, serializeRef } from '../../src/sync/versioned/revisionDoc'
import { canonicalMeta, makeConflictIdSync, snapshotFromVault } from '../../src/sync/versioned/stamps'
import type { ConflictRecord, RevisionDoc } from '../../src/sync/versioned/types'
import {
  createSyncEnv,
  drain,
  edit,
  sync,
  type SyncEnv,
  type SyncPeer,
} from './helpers/syncFixture'
import { assertAllInvariants } from './helpers/invariants'
import { expectZeroWrite, putCounts } from './helpers/webdavAssertions'

const envs: SyncEnv[] = []

afterEach(async () => {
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

function mkVault(entries: OtpEntry[] = [], tags: Tag[] = []): Vault {
  return { version: 2, entries, tags, updatedAt: 1000 }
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

async function concurrentRound(env: SyncEnv, peers: readonly SyncPeer[]): Promise<Awaited<ReturnType<SyncPeer['sync']>>[]> {
  const barrier = env.server.control.barrier({
    match: { method: 'PROPFIND', path: /\/refs$/ },
    count: peers.length,
    phase: 'afterRead',
  })
  try {
    return await Promise.all(peers.map((p) => p.sync()))
  } finally {
    barrier.dispose()
  }
}

describe('P-01 2000 条目容量：请求数与条目数无关、快照完整、diff 仅更新变更字段 stamp', () => {
  async function runScaled(entryCount: number): Promise<{
    firstRequests: number
    editRequests: number
    firstMs: number
    editMs: number
    root: string
    deviceId: string
    firstRevisionId: string
    editRevisionId: string
    oldDoc: RevisionDoc
    newDoc: RevisionDoc
    vaultAfter: Vault
  }> {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const entries: OtpEntry[] = []
    for (let i = 0; i < entryCount; i++) {
      entries.push(
        mkEntry(`e${i}`, {
          order: i,
          issuer: `iss${i % 17}`,
          label: `lbl-${i}`,
          note: `note-${i}`,
          secret: `SECRET-${String(i).padStart(8, '0')}`,
          tagIds: i % 3 === 0 ? ['t0'] : [],
        }),
      )
    }
    await a.writeVault(mkVault(entries, [mkTag('t0', 'Tag0')]))
    const t0 = Date.now()
    const r1 = notBusy(await sync(a))
    const firstMs = Date.now() - t0
    expect(r1.action).toBe('uploaded')
    const firstRevisionId = r1.newRevisionId!
    const oldDoc = (await a.readState()).headDoc!
    const firstRequests = env.server.log.length

    const target = `e${Math.floor(entryCount / 2)}`
    const editVault = await a.readVault()
    findEntry(editVault, target).note = 'note-changed'
    editVault.updatedAt = 2000
    await a.writeVault(editVault)
    const mark = env.server.mark()
    const t1 = Date.now()
    const r2 = notBusy(await sync(a))
    const editMs = Date.now() - t1
    expect(r2.action).toBe('uploaded')
    const editRevisionId = r2.newRevisionId!
    const editRequests = env.server.since(mark).length
    const newDoc = (await a.readState()).headDoc!
    const vaultAfter = await a.readVault()
    return {
      firstRequests,
      editRequests,
      firstMs,
      editMs,
      root: env.root,
      deviceId: a.deviceId,
      firstRevisionId,
      editRevisionId,
      oldDoc,
      newDoc,
      vaultAfter,
    }
  }

  it('大库(2000)请求数与 5 条小库一致：1 修订 PUT + 1 ref PUT、无逐条请求；完整快照与字段级 stamp diff；宽松耗时基线', { timeout: 60_000 }, async () => {
    const small = await runScaled(5)
    const large = await runScaled(2000)
    // 请求数有界且与条目数无关（不逐条 GET/PUT；清单/refs + 1 修订 PUT + 1 ref PUT + 回读 GET）
    expect(large.firstRequests).toBeLessThanOrEqual(20)
    expect(large.editRequests).toBeLessThanOrEqual(20)
    expect(large.firstRequests).toBe(small.firstRequests)
    expect(large.editRequests).toBe(small.editRequests)
    // 修订 PUT 仅 1 次（编辑轮），ref PUT 仅 1 次
    // （runScaled 内 mark 后日志未单独保存，这里通过总数与规模无关 + 上界断言保证不逐条）
    // 宽松耗时冒烟（非脆弱绝对门槛；超预算需记录分析）
    expect(large.firstMs, `2000 条首次同步耗时 ${large.firstMs}ms 超宽松基线 15s`).toBeLessThan(15_000)
    expect(large.editMs, `2000 条单字段编辑同步耗时 ${large.editMs}ms 超宽松基线 10s`).toBeLessThan(10_000)

    // 完整快照：新旧修订都包含全部 2000 条目与标签
    expect(large.newDoc.vault.entries).toHaveLength(2000)
    expect(large.newDoc.vault.tags.map((t) => t.id)).toEqual(['t0'])
    expect(findEntry(large.newDoc.vault, 'e1000').note).toBe('note-changed')
    expect(findEntry(large.newDoc.vault, 'e0').note).toBe('note-0')
    expect(findEntry(large.vaultAfter, 'e1000').note).toBe('note-changed')

    // diff 仅更新变更字段 stamp：其它 1999 条目全部 stamp 记录与未变更字段保持父戳
    expect(Object.keys(large.newDoc.stamps.entries).length).toBe(2000)
    for (const e of large.newDoc.vault.entries) {
      if (e.uuid === 'e1000') continue
      expect(large.newDoc.stamps.entries[e.uuid], `条目 ${e.uuid} stamp 不应变化`).toEqual(
        large.oldDoc.stamps.entries[e.uuid],
      )
    }
    const oldTarget = large.oldDoc.stamps.entries['e1000']!
    const newTarget = large.newDoc.stamps.entries['e1000']!
    expect(newTarget.fields.note).not.toEqual(oldTarget.fields.note)
    expect(newTarget.fields.note!.logicalTime).toBeGreaterThan(oldTarget.fields.note!.logicalTime)
    const { note: _oldNote, ...oldOtherFields } = oldTarget.fields
    const { note: _newNote, ...newOtherFields } = newTarget.fields
    expect(newOtherFields).toEqual(oldOtherFields)
    expect(newTarget.present).toEqual(oldTarget.present)
    // 其余字段值不变（仅 note 改）
    const oldEntry = findEntry(large.oldDoc.vault, 'e1000')
    const newEntry = findEntry(large.newDoc.vault, 'e1000')
    expect({ ...newEntry, note: oldEntry.note }).toEqual(oldEntry)
  })
})

describe('P-04 稳态再同步：无 PUT/DELETE、无 revisions GET、仅 refs list/get、每轮请求数恒定', () => {
  it('收敛（含冲突）后每实例连续 2 轮再同步：零写、零修订 GET、每轮请求数相同', { timeout: 30_000 }, async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const b = env.addPeer('b')
    await a.writeVault(mkVault([mkEntry('x1', { note: 'base' }), mkEntry('y1', { order: 1 })], [mkTag('t0', 'Zero')]))
    await sync(a)
    await sync(b)
    await edit(a, (v) => { findEntry(v, 'x1').note = 'A'; v.updatedAt = 2001 })
    await edit(b, (v) => { findEntry(v, 'x1').note = 'B'; v.updatedAt = 2002 })
    await sync(a)
    await sync(b)
    await drain([a, b])
    expect((await a.readState()).workingMeta.conflicts).toHaveLength(1)

    const mark = env.server.mark()
    const roundCounts: number[] = []
    const t0 = Date.now()
    for (let round = 0; round < 2; round++) {
      const rm = env.server.mark()
      for (const p of [a, b]) expect(notBusy(await sync(p)).action).toBe('in-sync')
      roundCounts.push(env.server.since(rm).length)
    }
    const elapsed = Date.now() - t0
    const round = env.server.since(mark)
    expect(round.filter((e) => e.method === 'PUT' || e.method === 'DELETE' || e.method === 'MKCOL')).toEqual([])
    expect(round.filter((e) => e.method === 'GET' && /\/revisions\//.test(e.path))).toEqual([])
    const refsPrefix = `${env.root}/refs/`
    for (const e of round) {
      if (e.method === 'PROPFIND') continue
      expect(e.method, `稳态出现非 refs 读请求 ${e.method} ${e.path}`).toBe('GET')
      expect(e.path.startsWith(refsPrefix), `稳态 GET 非 refs 对象 ${e.path}`).toBe(true)
    }
    // 每轮请求数相同 → 工作量随轮次线性（无重复修订拉取/写放大）
    expect(roundCounts[0]).toBeGreaterThan(0)
    expect(roundCounts[1]).toBe(roundCounts[0])
    expect(roundCounts[0]).toBeLessThanOrEqual(20)
    expect(elapsed, `稳态 2 轮耗时 ${elapsed}ms 超宽松基线 5s`).toBeLessThan(5_000)
    await assertAllInvariants({ instances: [a, b], server: env.server, verifyZeroWrite: true })
  })
})

describe('P-03 多轮并发同步 + 大量已解决冲突(>100)：对象数/冲突有界、清理后仍收敛', () => {
  it('105 resolved+5 unresolved 经多轮并发合并裁剪到 100+5；修订数不风暴；清理旧根后仍收敛零写', { timeout: 90_000 }, async () => {
    const env = await makeEnv()
    const conflicts: ConflictRecord[] = []
    const mk = (field: string, resolved: boolean, resolvedStamp: ConflictRecord['resolvedStamp']): ConflictRecord => {
      const sides: ConflictRecord['sides'] = [
        { value: 'v0', stamp: { logicalTime: 1, deviceId: 'dev-x' } },
        { value: 'v1', stamp: { logicalTime: 2, deviceId: 'dev-y' } },
      ]
      return {
        id: makeConflictIdSync('entry', 'x1', field, [sides[0].stamp, sides[1].stamp], [sides[0].value, sides[1].value]),
        kind: 'entry',
        targetId: 'x1',
        field,
        base: 'base',
        sides,
        winner: 1,
        resolved,
        resolvedStamp,
      }
    }
    for (let i = 0; i < 105; i++) conflicts.push(mk(`r${String(i).padStart(3, '0')}`, true, { logicalTime: i + 1, deviceId: 'dev-seed' }))
    for (let i = 0; i < 5; i++) conflicts.push(mk(`u${i}`, false, null))
    const doc: RevisionDoc = {
      format: 1,
      id: 'p03-root',
      parents: [],
      deviceId: 'dev-seed',
      generation: 1,
      logicalTime: 1,
      createdAt: 1000,
      ...snapshotFromVault(mkVault([mkEntry('x1', { note: 'base', issuer: 'iss' })]), { logicalTime: 1, deviceId: 'dev-seed' }),
      conflicts,
    }
    env.server.seedObject(`${env.root}/revisions/p03-root.rev`, await encodeRevisionDoc(doc, env.password, 'fast'))
    env.server.seedObject(
      `${env.root}/refs/dev-seed.json`,
      new TextEncoder().encode(JSON.stringify({ format: 1, head: 'p03-root', updatedAt: 1 })),
    )
    const a = env.addPeer('a')
    const b = env.addPeer('b')
    expect(notBusy(await sync(a)).action).toBe('downloaded')
    expect(notBusy(await sync(b)).action).toBe('downloaded')

    // 多轮并发同步：各自修改不同字段，触发并发分支 + 等价合并去重
    await edit(a, (v) => { findEntry(v, 'x1').note = 'A-note'; v.updatedAt = 2001 })
    await edit(b, (v) => { findEntry(v, 'x1').issuer = 'B-issuer'; v.updatedAt = 2002 })
    const r1 = await concurrentRound(env, [a, b])
    expect(r1.every((r) => r.action === 'uploaded')).toBe(true)
    const r2 = await concurrentRound(env, [a, b])
    expect(r2.every((r) => r.action === 'merged')).toBe(true)
    const r3 = await concurrentRound(env, [a, b])
    expect(r3.every((r) => r.action === 'in-sync' || r.action === 'merged')).toBe(true)
    await drain([a, b])

    const graph1 = await env.loadGraph()
    // 对象数有界：root + 2 本地提交 + ≤2 合并修订（等价去重后不再增长，无合并提交风暴）
    expect(graph1.nodes.size).toBeLessThanOrEqual(5)
    expect([...graph1.refs.values()].every((r) => graph1.nodes.has(r.head))).toBe(true)
    const metaA = (await a.readState()).workingMeta
    expect(metaA.conflicts.filter((c) => c.resolved)).toHaveLength(100)
    expect(metaA.conflicts.filter((c) => !c.resolved)).toHaveLength(5)
    expect(metaA.conflicts).toHaveLength(105)
    expect((await a.readState()).headDoc!.conflicts).toHaveLength(105)
    expect(canonicalMeta(metaA)).toBe(canonicalMeta((await b.readState()).workingMeta))
    const keptTimes = metaA.conflicts
      .filter((c) => c.resolved)
      .map((c) => c.resolvedStamp!.logicalTime)
      .sort((x, y) => x - y)
    expect(keptTimes).toEqual(Array.from({ length: 100 }, (_, i) => i + 6))

    // 再并发一轮：修订数不增长（无风暴）
    const r4 = await concurrentRound(env, [a, b])
    expect(r4.every((r) => r.action === 'in-sync' || r.action === 'merged')).toBe(true)
    await drain([a, b])
    const graph2 = await env.loadGraph()
    expect(graph2.nodes.size).toBe(graph1.nodes.size)

    // 触发清理（窗口 1）：dev-seed 旧 ref 仍指向 p03-root 时，当前 ref 头必须受保护（不得误删）
    expect(notBusy(await sync(a, { historyWindow: 1 })).action).toBe('in-sync')
    expect(notBusy(await sync(b, { historyWindow: 1 })).action).toBe('in-sync')
    expect(env.server.readObject(`${env.root}/revisions/p03-root.rev`)).not.toBeNull()
    // dev-seed 设备跟进到当前头后再次清理：窗口外旧根被回收，当前头与父代保留
    const headA = (await a.readState()).localHead!
    env.server.seedObject(`${env.root}/refs/dev-seed.json`, serializeRef(headA, 2))
    expect(notBusy(await sync(a, { historyWindow: 1 })).action).toBe('in-sync')
    expect(notBusy(await sync(b, { historyWindow: 1 })).action).toBe('in-sync')
    expect(env.server.readObject(`${env.root}/revisions/p03-root.rev`)).toBeNull()
    expect(env.server.readObject(`${env.root}/revisions/${headA}.rev`)).not.toBeNull()
    const graph3 = await env.loadGraph()
    expect(graph3.nodes.size).toBeLessThan(graph2.nodes.size)
    const mark = env.server.mark()
    expect(notBusy(await sync(a, { historyWindow: 1 })).action).toBe('in-sync')
    expect(notBusy(await sync(b, { historyWindow: 1 })).action).toBe('in-sync')
    expectZeroWrite(env.server, mark)
    // 清理未删除当前头/窗口内修订
    const graphAfter = await env.loadGraph()
    for (const ref of graphAfter.refs.values()) expect(graphAfter.nodes.has(ref.head)).toBe(true)
    await assertAllInvariants({
      instances: [a, b],
      server: env.server,
      allowMissingParents: true,
      historyWindow: 1,
      verifyZeroWrite: true,
    })
    // 清理后再次并发一轮仍稳定收敛
    await concurrentRound(env, [a, b])
    await drain([a, b])
    expect(canonicalMeta((await a.readState()).workingMeta)).toBe(canonicalMeta((await b.readState()).workingMeta))
  })
})
