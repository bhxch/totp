// packages/core/test/versionedSync/lease.test.ts
// Task 16：K-01..K-06 租约互斥/接管/无租约回退/释放幂等的 core/引擎侧补齐
// （宿主 Tauri/Web Locks 实现见 apps/desktop/test/tauriSyncLease.test.ts 与 apps/extension/test/webLocksSyncLease.test.ts）。
import { afterEach, describe, expect, it } from 'vitest'
import type { OtpEntry, Vault } from '../../src/model'
import type { BackupSource } from '../../src/backup/sources'
import type { CloudBackend, CloudCred, WebdavCred } from '../../src/cloud/backend'
import { createMemoryStorage } from '../../src/storage/memory'
import { parseRef } from '../../src/sync/versioned/revisionDoc'
import { MemorySyncLease, withSyncLease } from '../../src/sync/versioned/lease'
import {
  isVersionedPrimaryEligible,
  syncVersionedPrimaryAndReplicas,
} from '../../src/sync/versioned/primaryMultiTarget'
import { emptyVersionedSyncState } from '../../src/sync/versioned/stateStore'
import type { SyncLease, SyncLeaseHandle, SyncStore } from '../../src/sync/versioned/types'
import {
  createFakeClock,
  createSyncEnv,
  drain,
  edit,
  sync,
  type FakeClock,
  type SyncEnv,
  type SyncPeer,
} from './helpers/syncFixture'
import { assertAllInvariants } from './helpers/invariants'
import { expectZeroWrite } from './helpers/webdavAssertions'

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

function mkVault(entries: OtpEntry[] = []): Vault {
  return { version: 2, entries, tags: [], updatedAt: 1000 }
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

/** 带 TTL 的租约测试替身：持有者不释放（模拟上下文崩溃）时到期后可被接管；release 幂等且按 token 归属。 */
class TtlSyncLease implements SyncLease {
  private held: { token: symbol; expiresAt: number } | null = null
  constructor(private readonly clock: FakeClock, private readonly ttlMs: number) {}

  async acquire(_key: string): Promise<SyncLeaseHandle | null> {
    const now = this.clock.now()
    if (this.held !== null && now < this.held.expiresAt) return null
    const token = Symbol('lease')
    this.held = { token, expiresAt: now + this.ttlMs }
    return {
      release: async () => {
        if (this.held?.token === token) this.held = null
      },
    }
  }
}

describe('K-01/K-02 跨上下文租约互斥：被拒上下文零云请求，持有者完成后可重试', () => {
  it('两上下文共享 storage/deviceId/租约后端：A 持租约在同步中时 B 立即 busy 且零请求；A 完成后 B 重试 in-sync', { timeout: 30_000 }, async () => {
    const env = await makeEnv()
    const sharedStorage = createMemoryStorage()
    const sharedLease = new MemorySyncLease()
    const ctxA = env.addPeer('a', {
      deviceId: 'dev-shared',
      username: 'shared',
      storage: sharedStorage,
      lease: sharedLease,
      seed: 111,
    })
    await ctxA.writeVault(mkVault([mkEntry('x1', { note: 'base' })]))
    expect(notBusy(await sync(ctxA)).action).toBe('uploaded')
    const ctxB = env.addPeer('b', {
      deviceId: 'dev-shared',
      username: 'shared',
      storage: sharedStorage,
      lease: sharedLease,
      seed: 222,
    })
    expect(notBusy(await sync(ctxB)).action).toBe('in-sync')

    // A 进入同步并挂起在 refs 列表读取（持有租约）
    const barrier = env.server.control.barrier({
      match: { method: 'PROPFIND', path: /\/refs$/ },
      count: 1,
      autoRelease: false,
    })
    const pA = sync(ctxA)
    await barrier.waitArrived()
    const mark = env.server.mark()
    const rB = await sync(ctxB)
    expect(rB.action).toBe('busy')
    expect(env.server.since(mark), 'K-01 被拒上下文不得产生任何云请求').toEqual([])

    barrier.releaseAll()
    barrier.dispose()
    const rA = notBusy(await pA)
    expect(rA.action).toBe('in-sync')
    // A 完成后重试 B：成功且收敛；本端 ref 不被并发覆盖
    expect(notBusy(await sync(ctxB)).action).toBe('in-sync')
    expect(parseRef(env.server.readObject(`${env.root}/refs/dev-shared.json`)!)!.head).toBe(
      (await ctxA.readState()).localHead,
    )
    await assertAllInvariants({ instances: [ctxA, ctxB], server: env.server })
  })

  it('K-02 A 在修订已 PUT、ref 尚未 PUT 的同步中被挂起：B 重试被拒零请求；放行后 A 完成、B 重试 in-sync', { timeout: 30_000 }, async () => {
    const env = await makeEnv()
    const sharedStorage = createMemoryStorage()
    const sharedLease = new MemorySyncLease()
    const ctxA = env.addPeer('a', {
      deviceId: 'dev-shared',
      username: 'shared',
      storage: sharedStorage,
      lease: sharedLease,
      seed: 111,
    })
    await ctxA.writeVault(mkVault([mkEntry('x1', { note: 'base' })]))
    expect(notBusy(await sync(ctxA)).action).toBe('uploaded')
    const ctxB = env.addPeer('b', {
      deviceId: 'dev-shared',
      username: 'shared',
      storage: sharedStorage,
      lease: sharedLease,
      seed: 222,
    })
    await edit(ctxA, (v) => { findEntry(v, 'x1').note = 'A-edit'; v.updatedAt = 2001 })
    const barrier = env.server.control.barrier({
      match: { method: 'PUT', path: `${env.root}/refs/dev-shared.json` },
      count: 1,
      autoRelease: false,
    })
    const pA = sync(ctxA)
    await barrier.waitArrived()
    const mark = env.server.mark()
    expect((await sync(ctxB)).action).toBe('busy')
    expect(env.server.since(mark)).toEqual([])

    barrier.releaseAll()
    barrier.dispose()
    const rA = notBusy(await pA)
    expect(rA.action).toBe('uploaded')
    const head = rA.state.localHead
    expect(head).not.toBeNull()
    // B 重试：同一持久存储/状态已更新，in-sync 且零写
    const mark2 = env.server.mark()
    expect(notBusy(await sync(ctxB)).action).toBe('in-sync')
    expectZeroWrite(env.server, mark2)
    expect(findEntry(await ctxB.readVault(), 'x1').note).toBe('A-edit')
    expect(parseRef(env.server.readObject(`${env.root}/refs/dev-shared.json`)!)!.head).toBe(head)
    // 同设备 ref 只有一个并发写者：本段仅 A 的 1 次 ref PUT
    expect(env.server.log.filter((e) => e.method === 'PUT' && e.path.endsWith('/refs/dev-shared.json'))).toHaveLength(2)
    await assertAllInvariants({ instances: [ctxA, ctxB], server: env.server })
  })

  it('同上下文串行同步不自锁（withSyncLease 重入不排队）：连续两次 sync 正常完成', async () => {
    const env = await makeEnv()
    const lease = new MemorySyncLease()
    const a = env.addPeer('a', { lease })
    await a.writeVault(mkVault([mkEntry('x1')]))
    expect(notBusy(await sync(a)).action).toBe('uploaded')
    expect(notBusy(await sync(a)).action).toBe('in-sync')
  })
})

describe('K-03 租约 TTL 过期接管（持有者崩溃不释放）', () => {
  it('A 同步中途崩溃（租约到期未释放）；到期前 B 被拒零请求，到期后 B 接管同步；A 遗留写完成后排空收敛', { timeout: 30_000 }, async () => {
    const env = await makeEnv()
    const clock = createFakeClock(500_000)
    const lease = new TtlSyncLease(clock, 1000)
    const a = env.addPeer('a', { clock, lease })
    await a.writeVault(mkVault([mkEntry('x1', { note: 'base' })]))
    expect(notBusy(await sync(a)).action).toBe('uploaded')
    const b = env.addPeer('b', { clock, lease })
    expect(notBusy(await sync(b)).action).toBe('downloaded')

    // A 在 ref PUT 前挂起（持有租约；修订已 PUT），随后时钟推进超过 TTL（模拟崩溃未释放）
    await edit(a, (v) => { findEntry(v, 'x1').note = 'A-crash-edit'; v.updatedAt = 2001 })
    const barrier = env.server.control.barrier({
      match: { method: 'PUT', path: `${env.root}/refs/${a.deviceId}.json`, client: 'a' },
      count: 1,
      autoRelease: false,
    })
    const pA = sync(a)
    await barrier.waitArrived()
    await edit(b, (v) => { findEntry(v, 'x1').issuer = 'B-edit'; v.updatedAt = 2002 })
    // 租约尚未过期：B 被拒且零请求
    const mark = env.server.mark()
    expect((await sync(b)).action).toBe('busy')
    expect(env.server.since(mark)).toEqual([])
    // 超过 TTL：崩溃上下文租约可被接管，B 正常同步发布自己的修订
    clock.advance(2000)
    const rB = notBusy(await sync(b))
    expect(rB.action).toBe('uploaded')
    expect(rB.newRevisionId).toBeDefined()
    // 放行 A：遗留的 ref PUT 完成（不覆盖 B 的 ref，各设备独立 ref key）
    barrier.releaseAll()
    barrier.dispose()
    const rA = notBusy(await pA)
    expect(rA.action).toBe('uploaded')
    // 排空收敛：双方改动均保留（同字段不冲突：A 改 note、B 改 issuer）
    await drain([a, b])
    const va = await a.readVault()
    expect(findEntry(va, 'x1').note).toBe('A-crash-edit')
    expect(findEntry(va, 'x1').issuer).toBe('B-edit')
    expect(parseRef(env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)!)!.head).toBe(
      (await a.readState()).localHead,
    )
    expect(parseRef(env.server.readObject(`${env.root}/refs/${b.deviceId}.json`)!)!.head).toBe(
      (await b.readState()).localHead,
    )
    await assertAllInvariants({
      instances: [a, b],
      server: env.server,
      leases: [{ lease, key: a.sourceId }],
      verifyZeroWrite: true,
    })
  })
})

describe('K-04 不同源租约互不阻塞 / 同源互斥', () => {
  it('共享租约对象按 sourceId 键隔离：primary 键被占时其它 sourceId 仍可同步，primary 自身 busy', { timeout: 30_000 }, async () => {
    const env = await makeEnv()
    const sharedLease = new MemorySyncLease()
    const a = env.addPeer('a', { lease: sharedLease })
    const b = env.addPeer('b', { sourceId: 'secondary', lease: sharedLease })
    expect(notBusy(await sync(a)).action).toBe('in-sync')
    expect(notBusy(await sync(b)).action).toBe('in-sync')

    const held = await sharedLease.acquire('primary')
    expect(held).not.toBeNull()
    const mark = env.server.mark()
    expect((await sync(a)).action).toBe('busy')
    expect(env.server.since(mark)).toEqual([])
    // 不同源（secondary 键）不被阻塞
    expect(notBusy(await sync(b)).action).toBe('in-sync')
    await held!.release()
    expect(notBusy(await sync(a)).action).toBe('in-sync')
  })
})

describe('K-05 无租约宿主不进入 v2（路由判定 + busy 零 store 触达）', () => {
  it('isVersionedPrimaryEligible 无租约 false；syncVersionedPrimaryAndReplicas 租约拒绝时零 store/状态触达', async () => {
    const source: BackupSource = {
      id: 'primary',
      kind: 'webdav',
      name: 'primary',
      retention: { type: 'overwrite' },
      enabled: true,
      role: 'primary',
    }
    expect(isVersionedPrimaryEligible(source, 'webdav', false)).toBe(false)
    expect(isVersionedPrimaryEligible(source, 'webdav', true)).toBe(true)

    const touches: string[] = []
    const store: SyncStore = {
      async list() { touches.push('list'); return [] },
      async get() { touches.push('get'); return null },
      async put() { touches.push('put') },
      async delete() { touches.push('delete') },
    }
    const cred: WebdavCred = { backend: 'webdav', serverUrl: 'http://example.invalid', username: 'u', password: 'p' }
    const res = await syncVersionedPrimaryAndReplicas({
      primary: {
        key: 'primary',
        source,
        cred: cred as CloudCred,
        backend: {} as CloudBackend,
      },
      replicas: [],
      store,
      vaultJson: JSON.stringify(mkVault([mkEntry('x1')])),
      password: 'p',
      deviceId: 'dev-x',
      lease: { acquire: async () => null },
      loadVersionedState: async () => { touches.push('loadState'); return emptyVersionedSyncState() },
      saveVersionedState: async () => { touches.push('saveState') },
      applyVaultJson: async () => { touches.push('applyVault') },
    })
    expect(res.primaryResult?.action).toBe('busy')
    expect(res.replica).toBeNull()
    expect(res.adopted).toBe(false)
    expect(touches, '无租约拒绝路径不得触达 store/状态/本地落盘').toEqual([])
  })
})

describe('K-06 租约释放幂等与陈旧句柄不破坏新持有者', () => {
  it('MemorySyncLease：重复释放幂等；已释放旧句柄再 release 不影响后续新获取的租约；withSyncLease 总是释放', async () => {
    const lease = new MemorySyncLease()
    const h1 = await lease.acquire('k')
    expect(h1).not.toBeNull()
    await h1!.release()
    await h1!.release()
    const h2 = await lease.acquire('k')
    expect(h2).not.toBeNull()
    await h1!.release() // 陈旧句柄：不得释放 h2 持有的租约
    expect(await lease.acquire('k')).toBeNull()
    await h2!.release()
    const h3 = await lease.acquire('k')
    expect(h3).not.toBeNull()
    await h3!.release()

    // withSyncLease 在 fn 抛错时同样释放，后续可再获取
    await expect(
      withSyncLease(lease, 'k2', async () => { throw new Error('boom') }),
    ).rejects.toThrow('boom')
    const h4 = await lease.acquire('k2')
    expect(h4).not.toBeNull()
    await h4!.release()
  })
})
