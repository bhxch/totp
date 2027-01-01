// packages/core/test/versionedSync/engineBasic.test.ts
// Task 7：引擎单端基础（B-01..B-08）、租约、错误零破坏、快进/应用失败与孤儿保护（G-08）。
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OtpEntry, Tag, Vault } from '../../src/model'
import type { SyncLease, SyncLeaseHandle, SyncStore, VersionedSyncState } from '../../src/sync/versioned/types'
import type { StorageAdapter } from '../../src/storage/adapter'
import { snapshotFromVault } from '../../src/sync/versioned/stamps'
import { decodeRevisionDoc, encodeRevisionDoc, parseRef, serializeRef } from '../../src/sync/versioned/revisionDoc'
import { docMeta } from '../../src/sync/versioned/localCommit'
import {
  emptyVersionedSyncState,
  loadVersionedSyncState,
  saveVersionedSyncState,
} from '../../src/sync/versioned/stateStore'
import { MemorySyncLease, withSyncLease } from '../../src/sync/versioned/lease'
import { runVersionedSync } from '../../src/sync/versioned/engine'
import { createMemoryStorage } from '../../src/storage/memory'
import { VAULT_KEY } from '../../src/storage/vaultStore'
import { DEFAULT_KDF_PROFILE } from '../../src/crypto/kdfProfile'
import {
  createSyncEnv,
  edit,
  sync,
  converged,
  type SyncEnv,
} from './helpers/syncFixture'
import { expectZeroWrite, putCounts } from './helpers/webdavAssertions'
import { assertAllInvariants } from './helpers/invariants'

const envs: SyncEnv[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const env of envs.splice(0)) await env.close()
})

async function makeEnv(
  opts?: Parameters<typeof createSyncEnv>[0],
): Promise<SyncEnv> {
  const env = await createSyncEnv(opts)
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

describe('withSyncLease / MemorySyncLease', () => {
  it('获取成功返回值并总是释放（正常/异常）', async () => {
    const lease = new MemorySyncLease()
    const r = await withSyncLease(lease, 's1', async () => 'ok')
    expect(r).toEqual({ acquired: true, value: 'ok' })
    // 已释放，可再次获取
    const again = await lease.acquire('s1')
    expect(again).not.toBeNull()
    await again!.release()

    await expect(withSyncLease(lease, 's1', async () => { throw new Error('fn boom') })).rejects.toThrow('fn boom')
    const after = await lease.acquire('s1')
    expect(after).not.toBeNull()
    await after!.release()
  })

  it('互斥：同 key 第二次返回 null（不调用 fn），不同 key 独立', async () => {
    const lease = new MemorySyncLease()
    let called = 0
    const h1 = await lease.acquire('k')
    expect(h1).not.toBeNull()
    const r = await withSyncLease(lease, 'k', async () => { called++; return 1 })
    expect(r).toEqual({ acquired: false })
    expect(called).toBe(0)
    const r2 = await withSyncLease(lease, 'other', async () => 2)
    expect(r2).toEqual({ acquired: true, value: 2 })
    await h1!.release()
    expect(await withSyncLease(lease, 'k', async () => 3)).toEqual({ acquired: true, value: 3 })
  })

  it('释放幂等；释放异常不掩盖主流程结果', async () => {
    const lease = new MemorySyncLease()
    const h = await lease.acquire('k')
    await h!.release()
    await expect(h!.release()).resolves.toBeUndefined()
    // 可重新获取（重复释放未误删新持有者）
    const h2 = await lease.acquire('k')
    expect(h2).not.toBeNull()
    await h2!.release()

    const throwing: SyncLease = {
      acquire: async (): Promise<SyncLeaseHandle> => ({
        release: async () => { throw new Error('release boom') },
      }),
    }
    await expect(withSyncLease(throwing, 'x', async () => 'value')).resolves.toEqual({ acquired: true, value: 'value' })
    await expect(withSyncLease(throwing, 'x', async () => { throw new Error('fn boom') })).rejects.toThrow('fn boom')
  })
})

describe('夹具：异步 storage 初始 vault 写入不竞态', () => {
  it('addPeer({vault}) 对延迟 set 的适配器在首次同步前完成写入', async () => {
    const env = await makeEnv()
    const base = createMemoryStorage()
    let setCalls = 0
    const delayed: StorageAdapter = {
      get: async (k) => {
        await Promise.resolve()
        return base.get(k)
      },
      set: async (k, v) => {
        setCalls++
        await new Promise((resolve) => setTimeout(resolve, 5))
        await base.set(k, v)
      },
      delete: (k) => base.delete(k),
    }
    const a = env.addPeer('a', { storage: delayed, vault: mkVault([mkEntry('x1')]) })
    const res = await sync(a)
    expect(res.action).toBe('uploaded')
    expect(findEntry(await a.readVault(), 'x1').uuid).toBe('x1')
    expect(setCalls).toBeGreaterThan(0)
  })
})

describe('B-01/B-02 首次同步与稳定态零写', () => {
  it('B-01 新实例非空 vault：生成根修订 + ref，状态对齐，修订自洽', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const x = mkEntry('x1', { note: 'hello' })
    await a.writeVault(mkVault([x]))
    const res = await sync(a)
    expect(res.action).toBe('uploaded')
    if (res.action === 'busy') throw new Error('unexpected busy')
    expect(res.applied).toBe(false)
    const revId = res.newRevisionId!
    expect(revId).toBeDefined()
    expect(res.state.localHead).toBe(revId)
    expect(res.state.headDoc?.id).toBe(revId)
    expect(res.state.pendingPublish).toBe(false)
    expect(res.conflicts).toEqual([])

    const graph = await env.loadGraph()
    expect(graph.ids()).toEqual([revId])
    const doc = graph.nodes.get(revId)!
    expect(doc.parents).toEqual([])
    expect(doc.generation).toBe(1)
    expect(doc.logicalTime).toBe(1)
    expect(doc.deviceId).toBe(a.deviceId)
    expect(doc.vault).toEqual(mkVault([x]))
    expect(doc.tombstones).toEqual([])
    expect(doc.conflicts).toEqual([])
    expect(doc.stamps.entries['x1']!.present).toEqual({ logicalTime: 1, deviceId: a.deviceId })
    expect(doc.stamps.entries['x1']!.fields.note).toEqual({ logicalTime: 1, deviceId: a.deviceId })

    const refBytes = env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)!
    const ref = parseRef(refBytes)!
    expect(ref).toEqual({ format: 1, head: revId, updatedAt: 1_700_000_000_000 })
    expect(graph.refs.get(a.deviceId)?.head).toBe(revId)

    const state = await a.readState()
    expect(state.localHead).toBe(revId)
    expect(state.headDoc).toEqual(doc)
    expect(state.workingMeta).toEqual(docMeta(doc))
  })

  it('B-02 稳定态再同步：in-sync 零写、无修订 GET、状态不变', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(mkVault([mkEntry('x1')]))
    await sync(a)
    const stateBefore = await a.readState()
    const mark = env.server.mark()
    const res = await sync(a)
    expect(res.action).toBe('in-sync')
    if (res.action === 'busy') throw new Error('unexpected busy')
    expect(res.applied).toBe(false)
    expect('newRevisionId' in res).toBe(false)
    expect(res.conflicts).toEqual([])
    expectZeroWrite(env.server, mark)
    expect(env.server.since(mark).some((e) => e.method === 'GET' && e.path.includes('/revisions/'))).toBe(false)
    expect(await a.readState()).toEqual(stateBefore)
  })

  it('B-07 空 vault 首次同步不提交、零写、localHead 保持 null；新增后提交根修订', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const mark = env.server.mark()
    const r1 = await sync(a)
    expect(r1.action).toBe('in-sync')
    expectZeroWrite(env.server, mark)
    expect((await a.readState()).localHead).toBeNull()
    expect((await a.readState()).headDoc).toBeNull()

    await edit(a, (v) => { v.entries.push(mkEntry('n1')) })
    const r2 = await sync(a)
    expect(r2.action).toBe('uploaded')
    if (r2.action === 'busy') throw new Error('unexpected busy')
    const graph = await env.loadGraph()
    const doc = graph.nodes.get(r2.newRevisionId!)!
    expect(doc.parents).toEqual([])
    expect(doc.vault.entries.map((e) => e.uuid)).toEqual(['n1'])
  })
})

describe('B-03 本地提交：新修订、stamp 继承、写序与墓碑继承', () => {
  it('脏编辑生成子修订：仅变更字段更新 stamp，旧墓碑保留，先修订后 ref', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const b = env.addPeer('b')
    await a.writeVault(mkVault([mkEntry('x1', { note: 'old' }), mkEntry('y1', { order: 1 })], [mkTag('t1', 'Work')]))
    await sync(a)
    const rootId = (await a.readState()).localHead!

    // 删除 y1 → 子修订带墓碑
    await edit(a, (v) => { v.entries = v.entries.filter((e) => e.uuid !== 'y1'); v.updatedAt = 2000 })
    const delRes = await sync(a)
    expect(delRes.action).toBe('uploaded')
    if (delRes.action === 'busy') throw new Error('unexpected busy')
    const headAfterDelete = delRes.state.localHead!
    expect(delRes.state.headDoc!.parents).toEqual([rootId])
    expect(delRes.state.headDoc!.generation).toBe(2)
    expect(delRes.state.headDoc!.logicalTime).toBe(2)
    expect(delRes.state.headDoc!.tombstones).toHaveLength(1)

    // B 先快进到当前头，再把 B 的 ref 改回根修订（合法的祖先远端头，应被过滤不参与合并）
    await sync(b)
    env.server.seedObject(`${env.root}/refs/${b.deviceId}.json`, serializeRef(rootId, 1))

    const mark = env.server.mark()
    await edit(a, (v) => { findEntry(v, 'x1').note = 'new'; v.updatedAt = 3000 })
    const res = await sync(a)
    expect(res.action).toBe('uploaded')
    if (res.action === 'busy') throw new Error('unexpected busy')
    const newId = res.newRevisionId!
    const doc = (await env.loadGraph()).nodes.get(newId)!
    expect(doc.parents).toEqual([headAfterDelete])
    expect(doc.generation).toBe(3)
    expect(doc.logicalTime).toBe(3)
    expect(doc.deviceId).toBe(a.deviceId)
    expect(doc.vault.entries.map((e) => e.uuid)).toEqual(['x1'])
    expect(findEntry(doc.vault, 'x1').note).toBe('new')
    // 变更字段 new stamp；未变字段与实体 present 沿用父戳；墓碑继承
    const stamp3 = { logicalTime: 3, deviceId: a.deviceId }
    const oldStamp = { logicalTime: 1, deviceId: a.deviceId }
    expect(doc.stamps.entries['x1']!.fields.note).toEqual(stamp3)
    expect(doc.stamps.entries['x1']!.fields.issuer).toEqual(oldStamp)
    expect(doc.stamps.entries['x1']!.present).toEqual(oldStamp)
    expect(doc.tombstones).toEqual([
      { kind: 'entry', id: 'y1', stamp: { logicalTime: 2, deviceId: a.deviceId } },
    ])
    expect(doc.stamps.entries['y1']).toBeDefined()
    expect(doc.stamps.tags['t1']).toBeDefined()

    // 先 PUT 修订（含回读 GET）后 PUT ref
    const requests = env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'GET')
    const revPut = requests.findIndex((e) => e.method === 'PUT' && e.path.endsWith(`/revisions/${newId}.rev`))
    const refPut = requests.findIndex((e) => e.method === 'PUT' && e.path.endsWith(`/refs/${a.deviceId}.json`))
    expect(revPut).toBeGreaterThanOrEqual(0)
    expect(refPut).toBeGreaterThan(revPut)
    const readback = requests.findIndex((e, i) => i > revPut && e.method === 'GET' && e.path.endsWith(`/revisions/${newId}.rev`))
    expect(readback).toBeGreaterThan(revPut)
    expect(readback).toBeLessThan(refPut)
    // 提交后状态对齐
    expect(res.state.headDoc).toEqual(doc)
    expect(res.state.workingMeta).toEqual(docMeta(doc))
  })

  it('localCommit / 快进均保留 legacyImportedHash', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const initial = emptyVersionedSyncState()
    initial.legacyImportedHash = 'legacy-hash-a'
    await a.writeState(initial)
    await a.writeVault(mkVault([mkEntry('x1')]))
    const res = await sync(a)
    expect(res.action).toBe('uploaded')
    if (res.action === 'busy') throw new Error('unexpected busy')
    expect(res.state.legacyImportedHash).toBe('legacy-hash-a')
    const b = env.addPeer('b')
    await b.editState((s) => { s.legacyImportedHash = 'legacy-hash-b' })
    const rb = await sync(b)
    expect(rb.action).toBe('downloaded')
    if (rb.action === 'busy') throw new Error('unexpected busy')
    expect(rb.state.legacyImportedHash).toBe('legacy-hash-b')
  })
})

describe('B-04/B-05 元数据脏判定与无回声', () => {
  it('B-04 仅标记冲突已解决（vault 不变）也提交新修订，并对端看到同一记录已解决', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const b = env.addPeer('b')
    await a.writeVault(mkVault([mkEntry('x1', { label: 'base' })]))
    await sync(a)
    await sync(b) // b 快进到根
    await edit(a, (v) => { findEntry(v, 'x1').label = 'from-a'; v.updatedAt = 2001 })
    await sync(a)
    await edit(b, (v) => { findEntry(v, 'x1').label = 'from-b'; v.updatedAt = 2002 })
    const rb = await sync(b) // 合并产生冲突
    expect(rb.action).toBe('merged')
    if (rb.action === 'busy') throw new Error('unexpected busy')
    expect(rb.conflicts).toHaveLength(1)
    expect(rb.conflicts[0]!.resolved).toBe(false)
    const ra = await sync(a) // 快进到合并头
    expect(ra.action).toBe('downloaded')
    if (ra.action === 'busy') throw new Error('unexpected busy')
    expect(ra.conflicts).toHaveLength(1)
    const conflictId = ra.conflicts[0]!.id
    const winnerValue = findEntry(await a.readVault(), 'x1').label
    // 用户确认解决：只改 workingMeta，不动 vault
    const vaultBefore = await a.readVaultJson()
    const resolvedStamp = { logicalTime: 50, deviceId: a.deviceId }
    await a.editState((s) => {
      s.workingMeta.conflicts = s.workingMeta.conflicts.map((c) =>
        c.id === conflictId ? { ...c, resolved: true, resolvedStamp } : c,
      )
    })
    const res = await sync(a)
    expect(res.action).toBe('uploaded')
    if (res.action === 'busy') throw new Error('unexpected busy')
    expect(res.applied).toBe(false)
    expect(res.newRevisionId).toBeDefined()
    expect(res.conflicts).toEqual([])
    expect(res.state.headDoc!.conflicts).toEqual([
      expect.objectContaining({ id: conflictId, resolved: true, resolvedStamp }),
    ])
    expect(await a.readVaultJson()).toBe(vaultBefore)
    const doc = (await env.loadGraph()).nodes.get(res.newRevisionId!)!
    expect(findEntry(doc.vault, 'x1').label).toBe(winnerValue)
    expect(doc.conflicts[0]!.resolved).toBe(true)

    const mark = env.server.mark()
    const rb2 = await sync(b)
    expect(rb2.action).toBe('downloaded')
    if (rb2.action === 'busy') throw new Error('unexpected busy')
    expect(rb2.applied).toBe(false) // vault 相同，仅元数据变化
    expect(rb2.state.workingMeta.conflicts).toEqual([
      expect.objectContaining({ id: conflictId, resolved: true, resolvedStamp }),
    ])
    // B 快进仅写 own ref，不新增修订
    expect(putCounts(env.server.since(mark), /\/revisions\//)).toEqual({})
    expect(putCounts(env.server.since(mark), `${env.root}/refs/${b.deviceId}.json`)).toEqual({
      [`${env.root}/refs/${b.deviceId}.json`]: 1,
    })
  })

  it('B-05 键序重排与推进顶层 rev 不触发脏提交或云写', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(mkVault([mkEntry('x1', { note: 'n' })]))
    await sync(a)
    const stateBefore = await a.readState()
    // (a) 仅重排 JSON 键序落盘
    const parsed = JSON.parse(await a.readVaultJson()) as Vault
    const reordered = JSON.stringify({
      updatedAt: parsed.updatedAt,
      tags: parsed.tags,
      entries: parsed.entries,
      version: parsed.version,
    })
    await a.writeVaultJson(reordered)
    let mark = env.server.mark()
    let res = await sync(a)
    expect(res.action).toBe('in-sync')
    expectZeroWrite(env.server, mark)
    expect((await a.readState()).localHead).toBe(stateBefore.localHead)
    // (b) 推进顶层 rev 水位
    const withRev = JSON.parse(reordered) as Vault
    withRev.rev = 99
    await a.writeVaultJson(JSON.stringify(withRev))
    mark = env.server.mark()
    res = await sync(a)
    expect(res.action).toBe('in-sync')
    expectZeroWrite(env.server, mark)
    expect((await a.readState()).localHead).toBe(stateBefore.localHead)
    // 模拟进程重启（仅用同一份持久化 storage 重建 store/句柄）：仍判定干净
    await a.restart()
    mark = env.server.mark()
    res = await sync(a)
    expect(res.action).toBe('in-sync')
    expectZeroWrite(env.server, mark)
    expect((await a.readState()).localHead).toBe(stateBefore.localHead)
  })
})

describe('B-06 墓碑与重建', () => {
  it('删除条目/标签生成墓碑；重建同 uuid 移除对应墓碑并保留新内容', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(mkVault([mkEntry('x1', { note: 'old', tagIds: ['t1'] })], [mkTag('t1', 'Work')]))
    await sync(a)
    await edit(a, (v) => {
      v.entries = []
      v.tags = []
      v.updatedAt = 2000
    })
    const r1 = await sync(a)
    expect(r1.action).toBe('uploaded')
    if (r1.action === 'busy') throw new Error('unexpected busy')
    const doc1 = r1.state.headDoc!
    const stamp = { logicalTime: 2, deviceId: a.deviceId }
    expect(doc1.tombstones).toEqual([
      { kind: 'entry', id: 'x1', stamp },
      { kind: 'tag', id: 't1', stamp },
    ])
    await edit(a, (v) => {
      v.entries.push(mkEntry('x1', { note: 'reborn', order: 5 }))
      v.updatedAt = 3000
    })
    const r2 = await sync(a)
    expect(r2.action).toBe('uploaded')
    if (r2.action === 'busy') throw new Error('unexpected busy')
    const doc2 = r2.state.headDoc!
    expect(doc2.tombstones).toEqual([{ kind: 'tag', id: 't1', stamp }])
    expect(findEntry(doc2.vault, 'x1').note).toBe('reborn')
    const newStamp = { logicalTime: 3, deviceId: a.deviceId }
    expect(doc2.stamps.entries['x1']!.present).toEqual(newStamp)
    expect(doc2.stamps.entries['x1']!.fields.note).toEqual(newStamp)
  })
})

describe('B-08 同上下文并发调用', () => {
  it('并发两次 sync 不产生重复修订/并发 ref PUT，最终稳定', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(mkVault([mkEntry('x1')]))
    const results = await Promise.all([sync(a), sync(a)])
    const uploaded = results.filter((r) => r.action === 'uploaded')
    expect(uploaded).toHaveLength(1)
    for (const r of results) {
      expect(['uploaded', 'busy', 'in-sync']).toContain(r.action)
    }
    const puts = putCounts(env.server.log, /\/revisions\//)
    expect(Object.values(puts)).toEqual([1])
    expect(putCounts(env.server.log, `${env.root}/refs/${a.deviceId}.json`)).toEqual({
      [`${env.root}/refs/${a.deviceId}.json`]: 1,
    })
    const graph = await env.loadGraph()
    expect(graph.ids()).toHaveLength(1)
    const res = await sync(a)
    expect(res.action).toBe('in-sync')
  })
})

describe('B-09 连续 5 次本地编辑后单次同步', () => {
  it('只产生一个含最终快照的本地提交，字段 stamps 反映最后变更；重复同步零写', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(mkVault([mkEntry('x1', { note: 'n0', issuer: 'i0' }), mkEntry('d1', { order: 1 })]))
    await sync(a)
    const before = (await a.readState()).headDoc!
    await edit(a, (v) => { findEntry(v, 'x1').note = 'n1'; v.updatedAt = 2001 })
    await edit(a, (v) => { findEntry(v, 'x1').note = 'n2'; v.updatedAt = 2002 })
    await edit(a, (v) => { findEntry(v, 'x1').issuer = 'i1'; v.updatedAt = 2003 })
    await edit(a, (v) => { v.entries.push(mkEntry('n1', { order: 2 })); v.updatedAt = 2004 })
    await edit(a, (v) => { v.entries = v.entries.filter((e) => e.uuid !== 'd1'); v.updatedAt = 2005 })
    const mark = env.server.mark()
    const res = await sync(a)
    expect(res.action).toBe('uploaded')
    if (res.action === 'busy') throw new Error('unexpected busy')
    const newId = res.newRevisionId!
    expect(putCounts(env.server.since(mark), /\/revisions\//)).toEqual({
      [`${env.root}/revisions/${newId}.rev`]: 1,
    })
    const doc = (await a.readState()).headDoc!
    expect(doc.parents).toEqual([before.id])
    expect(doc.vault.entries.map((e) => e.uuid).sort()).toEqual(['n1', 'x1'])
    expect(findEntry(doc.vault, 'x1').note).toBe('n2')
    expect(findEntry(doc.vault, 'x1').issuer).toBe('i1')
    const commit = { logicalTime: before.logicalTime + 1, deviceId: a.deviceId }
    expect(doc.stamps.entries['x1']!.fields.note).toEqual(commit)
    expect(doc.stamps.entries['x1']!.fields.issuer).toEqual(commit)
    expect(doc.stamps.entries['n1']!.present).toEqual(commit)
    expect(doc.tombstones).toContainEqual({ kind: 'entry', id: 'd1', stamp: commit })
    // 只新增一个修订（root + 1）
    expect((await env.loadGraph()).nodes.size).toBe(2)
    const mark2 = env.server.mark()
    expect((await sync(a)).action).toBe('in-sync')
    expectZeroWrite(env.server, mark2)
    await assertAllInvariants({ instances: [a], server: env.server })
  })
})

describe('租约 busy 与错误零破坏', () => {
  it('租约被占用返回 busy 且零回调/零云请求', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(mkVault([mkEntry('x1')]))
    const held = await a.lease.acquire(a.sourceId)
    expect(held).not.toBeNull()
    let loadCalls = 0
    const mark = env.server.mark()
    const res = await a.sync({
      loadVaultJson: async () => {
        loadCalls++
        return JSON.stringify({ version: 2, entries: [], tags: [], updatedAt: 0 })
      },
    })
    expect(res).toEqual({ action: 'busy' })
    expect(loadCalls).toBe(0)
    expect(env.server.since(mark)).toEqual([])
    expect((await a.readState()).localHead).toBeNull()
    await held!.release()
    const ok = await sync(a)
    expect(ok.action).toBe('uploaded')
  })

  it('损坏修订：解码失败抛错，零进一步云写、本地状态/vault 不变、坏对象不删除', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const b = env.addPeer('b')
    await a.writeVault(mkVault([mkEntry('x1')]))
    await sync(a)
    await sync(b)
    await edit(b, (v) => { v.entries.push(mkEntry('y1')) })
    const rb = await sync(b)
    if (rb.action === 'busy') throw new Error('unexpected busy')
    const bHead = rb.newRevisionId!
    env.server.corruptObject(`${env.root}/revisions/${bHead}.rev`, (d) => {
      d[0] = d[0]! ^ 0xff
      return d
    })
    const stateBefore = await a.readState()
    const vaultBefore = await a.readVaultJson()
    const mark = env.server.mark()
    await expect(sync(a)).rejects.toThrow()
    expectZeroWrite(env.server, mark)
    expect(env.server.since(mark).some((e) => e.method === 'DELETE')).toBe(false)
    expect(env.server.readObject(`${env.root}/revisions/${bHead}.rev`)).not.toBeNull()
    expect(await a.readState()).toEqual(stateBefore)
    expect(await a.readVaultJson()).toBe(vaultBefore)
  })

  it('错误口令：解码失败抛错，零云写、本地不变', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const b = env.addPeer('b')
    await a.writeVault(mkVault([mkEntry('x1')]))
    await sync(a)
    await edit(b, (v) => { v.entries.push(mkEntry('y1')) })
    await sync(b)
    // A 先同步过一次有本地头（到 H_B），B 再推进一个新头
    await sync(a)
    await edit(b, (v) => { v.entries.push(mkEntry('y2')); v.updatedAt = 2002 })
    await sync(b)
    const stateBefore = await a.readState()
    const vaultBefore = await a.readVaultJson()
    const mark = env.server.mark()
    await expect(a.sync({ password: '错误口令' })).rejects.toThrow()
    expectZeroWrite(env.server, mark)
    expect(await a.readState()).toEqual(stateBefore)
    expect(await a.readVaultJson()).toBe(vaultBefore)
    const ok = await sync(a)
    expect(ok.action).toBe('downloaded')
    expect(await converged([a, b])).toBe(true)
  })

  it('脏本地 + 远端损坏修订 / 错误口令：零 PUT/DELETE，本地状态与 vault 不变', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const b = env.addPeer('b')
    await a.writeVault(mkVault([mkEntry('x1', { note: 'base' })]))
    await sync(a)
    await sync(b)
    await edit(b, (v) => { v.entries.push(mkEntry('y1', { order: 1 })); v.updatedAt = 2001 })
    const rb = await sync(b)
    if (rb.action === 'busy') throw new Error('unexpected busy')
    const bHead = rb.newRevisionId!
    // A 本地有未发布改动（dirty），但尚未同步
    await edit(a, (v) => { findEntry(v, 'x1').note = 'local-edit'; v.updatedAt = 2002 })
    const stateBefore = await a.readState()
    const vaultBefore = await a.readVaultJson()
    expect(stateBefore.localHead).toBe(stateBefore.headDoc!.id)

    const snap = env.server.snapshot()
    env.server.corruptObject(`${env.root}/revisions/${bHead}.rev`, (d) => {
      d[0] = d[0]! ^ 0xff
      return d
    })
    let mark = env.server.mark()
    await expect(sync(a)).rejects.toThrow()
    expectZeroWrite(env.server, mark)
    expect(await a.readState()).toEqual(stateBefore)
    expect(await a.readVaultJson()).toBe(vaultBefore)
    expect(parseRef(env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)!)!.head).toBe(stateBefore.localHead)
    expect(env.server.readObject(`${env.root}/revisions/${bHead}.rev`)).not.toBeNull()
    env.server.restore(snap)

    // 损坏修复后换错误口令：同样零写、本地改动保留
    mark = env.server.mark()
    await expect(a.sync({ password: '错误口令' })).rejects.toThrow()
    expectZeroWrite(env.server, mark)
    expect(await a.readState()).toEqual(stateBefore)
    expect(await a.readVaultJson()).toBe(vaultBefore)
    expect(parseRef(env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)!)!.head).toBe(stateBefore.localHead)

    // 正常口令重试：脏本地改动与远端改动都保留并收敛
    const ok = await sync(a)
    expect(ok.action).toBe('merged')
    await sync(b)
    expect(await converged([a, b])).toBe(true)
    const va = await a.readVault()
    expect(findEntry(va, 'x1').note).toBe('local-edit')
    expect(findEntry(va, 'y1').order).toBe(1)
  })

  it('未知 mode 显式抛错，不静默走 apply 且零云请求', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(mkVault([mkEntry('x1')]))
    const mark = env.server.mark()
    await expect(a.sync({ mode: 'bogus' as never })).rejects.toThrow('不支持的版本化同步模式：bogus')
    expect(env.server.since(mark)).toEqual([])
    expect((await a.readState()).localHead).toBeNull()
    expect((await a.sync()).action).toBe('uploaded')
  })

  it('localHead 与 headDoc 不一致：按损坏状态抛错、零云请求、状态与 vault 不变', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(mkVault([mkEntry('x1')]))
    const stateBefore = await a.readState()
    const vaultBefore = await a.readVaultJson()
    const mark = env.server.mark()
    await expect(
      a.sync({
        loadState: async () => ({ ...emptyVersionedSyncState(), localHead: 'ghost-head' }),
      }),
    ).rejects.toThrow('版本化同步状态损坏：localHead 与 headDoc 不一致')
    expect(env.server.since(mark)).toEqual([])
    expect(await a.readState()).toEqual(stateBefore)
    expect(await a.readVaultJson()).toBe(vaultBefore)
  })

  it('修订上传回读不一致（字节翻转/长度不符/回读缺失）：抛错且不写 ref、状态不前移，重试成功', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(mkVault([mkEntry('x1')]))
    const makeBadStore = (mode: 'flip' | 'truncate' | 'missing'): SyncStore => {
      let revisionPuts = 0
      let revisionReads = 0
      return {
        list: (p) => a.store.list(p),
        get: async (k) => {
          const isRevision = k.startsWith('revisions/')
          if (isRevision && revisionPuts > revisionReads) {
            revisionReads++
            if (mode === 'missing') return null
            const bytes = (await a.store.get(k))!
            return mode === 'truncate' ? bytes.slice(0, 3) : (() => {
              const flipped = bytes.slice()
              flipped[0] = flipped[0]! ^ 0xff
              return flipped
            })()
          }
          return a.store.get(k)
        },
        put: async (k, d) => {
          if (k.startsWith('revisions/')) revisionPuts++
          await a.store.put(k, d)
        },
        delete: (k) => a.store.delete(k),
      }
    }
    for (const mode of ['flip', 'truncate', 'missing'] as const) {
      await expect(a.sync({ store: makeBadStore(mode) }), mode).rejects.toThrow('修订上传回读校验失败')
      expect(putCounts(env.server.log, new RegExp(`/refs/${a.deviceId}\\.json`))).toEqual({})
      expect((await a.readState()).localHead).toBeNull()
    }
    // 失败尝试留下孤儿修订无害；正常重试成功
    const ok = await sync(a)
    expect(ok.action).toBe('uploaded')
    if (ok.action === 'busy') throw new Error('unexpected busy')
    const graph = await env.loadGraph()
    expect(graph.refs.get(a.deviceId)?.head).toBe(ok.state.localHead)
    expect(graph.nodes.has(graph.refs.get(a.deviceId)!.head)).toBe(true)
  })

  it('list 返回已消失 ref / 重复 key 被安全忽略', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(mkVault([mkEntry('x1')]))
    const wrapped: SyncStore = {
      list: async (p) => {
        const keys = await a.store.list(p)
        const vanished = ['refs/vanished.json', 'refs/vanished.json']
        return keys.length > 0 ? [...vanished, keys[0]!, ...keys] : vanished
      },
      get: (k) => a.store.get(k),
      put: (k, d) => a.store.put(k, d),
      delete: (k) => a.store.delete(k),
    }
    const res = await a.sync({ store: wrapped })
    expect(res.action).toBe('uploaded')
    const graph = await env.loadGraph()
    expect([...graph.refs.keys()]).toEqual([a.deviceId])
  })

  it('直接调用 runVersionedSync 时 now/newId/profile 走缺省值', async () => {
    const storage = createMemoryStorage()
    const lease = new MemorySyncLease()
    const objects = new Map<string, Uint8Array>()
    const store: SyncStore = {
      list: async (prefix) => {
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort()
        return keys.length > 0 ? [keys[0]!, ...keys] : keys
      },
      get: async (k) => objects.get(k)?.slice() ?? null,
      put: async (k, d) => { objects.set(k, d.slice()) },
      delete: async (k) => { objects.delete(k) },
    }
    await storage.set(VAULT_KEY, JSON.stringify(mkVault([mkEntry('x1')])))
    const before = Date.now()
    const makeOpts = () => ({
      sourceId: 's1',
      store,
      lease,
      password: 'pw',
      deviceId: 'dev-direct',
      loadState: () => loadVersionedSyncState(storage, 's1'),
      saveState: (st: VersionedSyncState) => saveVersionedSyncState(storage, 's1', st),
      loadVaultJson: async () => (await storage.get(VAULT_KEY))!,
      applyVaultJson: async (json: string) => { await storage.set(VAULT_KEY, json) },
    })
    const result = await runVersionedSync(makeOpts())
    expect(result.action).toBe('uploaded')
    if (result.action === 'busy') throw new Error('unexpected busy')
    const headId = result.newRevisionId!
    expect(headId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    const revBytes = objects.get(`revisions/${headId}.rev`)!
    const envelope = JSON.parse(new TextDecoder().decode(revBytes)) as { kdf: { profile: string } }
    expect(envelope.kdf.profile).toBe(DEFAULT_KDF_PROFILE)
    const doc = await decodeRevisionDoc(revBytes, 'pw', headId)
    expect(doc.createdAt).toBeGreaterThanOrEqual(before)
    expect(doc.createdAt).toBeLessThanOrEqual(Date.now())
    const ref = parseRef(objects.get('refs/dev-direct.json')!)!
    expect(ref.head).toBe(headId)
    expect(ref.updatedAt).toBeGreaterThanOrEqual(before)
    // 稳定态再同步：list 返回重复 key 亦安全，判定 in-sync
    const again = await runVersionedSync(makeOpts())
    expect(again.action).toBe('in-sync')
    // 默认 lease key 为 sourceId：仍被占用时返回 busy
    const held = await lease.acquire('s1')
    expect(await runVersionedSync({
      sourceId: 's1', store, lease, password: 'pw', deviceId: 'dev-direct',
      loadState: () => { throw new Error('不应调用 loadState') },
      saveState: async () => {},
      loadVaultJson: async () => '{}',
      applyVaultJson: async () => {},
    })).toEqual({ action: 'busy' })
    await held!.release()
  })
})

describe('快进与合并应用失败', () => {
  it('新实例空库快进下载远端根：applied true、状态与 own ref 对齐，下一轮零写', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(mkVault([mkEntry('x1', { note: 'content' })]))
    const ra = await sync(a)
    if (ra.action === 'busy') throw new Error('unexpected busy')
    const rootId = ra.newRevisionId!
    const b = env.addPeer('b')
    const rb = await sync(b)
    expect(rb.action).toBe('downloaded')
    if (rb.action === 'busy') throw new Error('unexpected busy')
    expect(rb.applied).toBe(true)
    expect(rb.state.localHead).toBe(rootId)
    expect(rb.state.headDoc?.id).toBe(rootId)
    expect(findEntry(await b.readVault(), 'x1').note).toBe('content')
    expect(parseRef(env.server.readObject(`${env.root}/refs/${b.deviceId}.json`)!)!.head).toBe(rootId)
    const mark = env.server.mark()
    expect((await sync(b)).action).toBe('in-sync')
    expectZeroWrite(env.server, mark)
  })

  it('快进时 own ref 已指向目标头则跳过 ref PUT', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const b = env.addPeer('b')
    await a.writeVault(mkVault([mkEntry('x1', { note: 'base' })]))
    await sync(a)
    await sync(b) // b 到根
    await edit(a, (v) => { findEntry(v, 'x1').note = 'remote-change'; v.updatedAt = 2001 })
    const ra = await sync(a)
    if (ra.action === 'busy') throw new Error('unexpected busy')
    const headA = ra.newRevisionId!
    // 模拟上次快进在写 ref 后、保存状态前崩溃：own ref 已指向远端头，本地状态仍旧
    env.server.seedObject(`${env.root}/refs/${b.deviceId}.json`, serializeRef(headA, 2001))
    const mark = env.server.mark()
    const rb = await sync(b)
    expect(rb.action).toBe('downloaded')
    if (rb.action === 'busy') throw new Error('unexpected busy')
    expect(rb.applied).toBe(true)
    expect(rb.state.localHead).toBe(headA)
    expect(env.server.since(mark).filter((e) => e.method === 'PUT').length).toBe(0)
    expect(findEntry(await b.readVault(), 'x1').note).toBe('remote-change')
    const mark2 = env.server.mark()
    expect((await sync(b)).action).toBe('in-sync')
    expectZeroWrite(env.server, mark2)
  })

  it('快进应用失败：不前移状态/不写 ref；重试成功', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const b = env.addPeer('b')
    await a.writeVault(mkVault([mkEntry('x1', { note: 'base' })]))
    await sync(a)
    await sync(b)
    await edit(a, (v) => { findEntry(v, 'x1').note = 'changed'; v.updatedAt = 2001 })
    const ra = await sync(a)
    if (ra.action === 'busy') throw new Error('unexpected busy')
    const headA = ra.newRevisionId!
    const stateBefore = await b.readState()
    const vaultBefore = await b.readVaultJson()
    const mark = env.server.mark()
    await expect(b.sync({ applyVaultJson: async () => { throw new Error('apply boom') } })).rejects.toThrow('apply boom')
    expect(await b.readState()).toEqual(stateBefore)
    expect(await b.readVaultJson()).toBe(vaultBefore)
    expect(env.server.since(mark).filter((e) => e.method === 'PUT')).toEqual([])
    const retry = await sync(b)
    expect(retry.action).toBe('downloaded')
    if (retry.action === 'busy') throw new Error('unexpected busy')
    expect(retry.state.localHead).toBe(headA)
    expect(retry.applied).toBe(true)
    expect(findEntry(await b.readVault(), 'x1').note).toBe('changed')
  })

  it('合并修订上传后应用失败：本地状态不前移到合并头，重试快进落地且不新增修订', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const b = env.addPeer('b')
    await a.writeVault(mkVault([mkEntry('x1', { note: 'base' })]))
    await sync(a)
    await sync(b)
    await edit(a, (v) => { findEntry(v, 'x1').note = 'from-a'; v.updatedAt = 2001 })
    await sync(a)
    await edit(b, (v) => { v.entries.push(mkEntry('y1', { note: 'from-b' })); v.updatedAt = 2002 })
    const stateBefore = await b.readState()
    await expect(
      b.sync({ applyVaultJson: async () => { throw new Error('apply boom') } }),
    ).rejects.toThrow('apply boom')
    const afterFail = await b.readState()
    // 本地提交状态已保存（H_B），但未前移到合并修订
    expect(afterFail.localHead).not.toBe(stateBefore.localHead)
    expect(afterFail.headDoc!.parents).toEqual([stateBefore.localHead])
    expect(findEntry(await b.readVault(), 'x1').note).toBe('base')
    expect((await b.readVault()).entries.some((e) => e.uuid === 'y1')).toBe(true)
    const graphAfterFail = await env.loadGraph()
    const bRefHead = graphAfterFail.refs.get(b.deviceId)!.head
    expect(graphAfterFail.nodes.has(bRefHead)).toBe(true)
    expect(bRefHead).not.toBe(afterFail.localHead)
    const revCount = graphAfterFail.nodes.size
    const retry = await sync(b)
    expect(retry.action).toBe('downloaded')
    if (retry.action === 'busy') throw new Error('unexpected busy')
    expect(retry.applied).toBe(true)
    expect(retry.state.localHead).toBe(bRefHead)
    expect(findEntry(await b.readVault(), 'x1').note).toBe('from-a')
    const graphAfter = await env.loadGraph()
    expect(graphAfter.nodes.size).toBe(revCount)
    await sync(a)
    expect(await converged([a, b])).toBe(true)
  })
})

describe('无效 ref、孤儿修订与错误隔离', () => {
  it('畸形/缺失目标/嵌套 ref 被忽略并告警，不删除对象且不阻断正常同步', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const b = env.addPeer('b')
    await a.writeVault(mkVault([mkEntry('x1')]))
    await sync(a) // 根 R
    await sync(b) // 快进 R
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ghost = JSON.stringify({ format: 1, head: 'missing-rev', updatedAt: 1 })
    env.server.seedObject(`${env.root}/refs/ghost.json`, ghost)
    env.server.seedObject(`${env.root}/refs/ghost2.json`, ghost)
    env.server.seedObject(`${env.root}/refs/bad.json`, 'not-json')
    env.server.seedObject(`${env.root}/refs/weird.txt`, 'x')
    env.server.seedObject(`${env.root}/refs/sub/nested.json`, ghost)
    await edit(b, (v) => { v.entries.push(mkEntry('y1')) })
    const rb = await sync(b)
    expect(rb.action).toBe('uploaded')
    if (rb.action === 'busy') throw new Error('unexpected busy')
    expect(warn).toHaveBeenCalled()
    const warnTexts = warn.mock.calls.map((args) => args.map(String).join(' '))
    expect(warnTexts.some((m) => m.includes('weird.txt'))).toBe(true) // 畸形 key 告警
    expect(warnTexts.some((m) => m.includes('sub/nested.json'))).toBe(true)
    expect(warnTexts.some((m) => m.includes('bad.json'))).toBe(true) // 解析失败告警
    expect(warnTexts.some((m) => m.includes('ghost.json'))).toBe(true) // 缺失目标告警
    // 无效 ref 对象保留（不删除/不覆盖）
    expect(env.server.readObject(`${env.root}/refs/ghost.json`)).not.toBeNull()
    expect(env.server.readObject(`${env.root}/refs/bad.json`)).not.toBeNull()
    expect(env.server.readObject(`${env.root}/refs/weird.txt`)).not.toBeNull()
    expect(env.server.readObject(`${env.root}/refs/sub/nested.json`)).not.toBeNull()
    // 畸形 key 不发 GET
    expect(env.server.log.some((e) => e.method === 'GET' && (e.path.endsWith('/refs/weird.txt') || e.path.endsWith('/refs/sub/nested.json')))).toBe(false)
    // A 快进 B 的合法头（忽略无效 ref）
    const ra = await sync(a)
    expect(ra.action).toBe('downloaded')
    if (ra.action === 'busy') throw new Error('unexpected busy')
    expect((await a.readVault()).entries.map((e) => e.uuid).sort()).toEqual(['x1', 'y1'])
    expect(env.server.log.some((e) => e.method === 'DELETE')).toBe(false)
  })

  it('G-08 孤儿修订（有效与损坏）不被引用则不读取、不阻断同步，仍保留在服务器', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(mkVault([mkEntry('x1')]))
    await sync(a)
    const orphanSnap = snapshotFromVault(mkVault([mkEntry('orphan1')]), { logicalTime: 1, deviceId: 'dev-orphan' })
    const orphanDoc = {
      format: 1 as const,
      id: 'orphan-ok',
      parents: [],
      deviceId: 'dev-orphan',
      generation: 1,
      logicalTime: 1,
      createdAt: 1,
      ...orphanSnap,
    }
    const orphanBytes = await encodeRevisionDoc(orphanDoc, env.password, env.profile)
    env.server.seedObject(`${env.root}/revisions/orphan-ok.rev`, orphanBytes)
    env.server.seedObject(`${env.root}/revisions/orphan-bad.rev`, new Uint8Array([1, 2, 3, 4]))
    const mark = env.server.mark()
    await edit(a, (v) => { findEntry(v, 'x1').note = 'changed'; v.updatedAt = 2001 })
    const res = await sync(a)
    expect(res.action).toBe('uploaded')
    const requests = env.server.since(mark)
    expect(requests.some((e) => e.path.includes('orphan-ok') || e.path.includes('orphan-bad'))).toBe(false)
    expect(env.server.readObject(`${env.root}/revisions/orphan-ok.rev`)).not.toBeNull()
    expect(env.server.readObject(`${env.root}/revisions/orphan-bad.rev`)).not.toBeNull()
    const graph = await env.loadGraph({ strict: false })
    expect(graph.orphans.map((d) => d.id)).toContain('orphan-ok')
    expect(graph.errors.map((e) => e.path)).toEqual([`${env.root}/revisions/orphan-bad.rev`])
  })
})
