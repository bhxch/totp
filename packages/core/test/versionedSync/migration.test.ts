// packages/core/test/versionedSync/migration.test.ts
// Task 8：旧格式导入与共存 M-01..M-07（引擎级；旧对象为复用 backup/envelope 的真实密文对象，真实 HTTP）。
import { afterEach, describe, expect, it } from 'vitest'
import type { OtpEntry, Tag, Vault } from '../../src/model'
import type { RevisionDoc } from '../../src/sync/versioned/types'
import type { VersionedLegacyReader } from '../../src/sync/versioned/engine'
import type { SyncLease, SyncLeaseHandle } from '../../src/sync/versioned/types'
import { openBackupEnvelope, createBackupEnvelope } from '../../src/backup/envelope'
import { canonicalJson, sha256HexSync } from '../../src/cloud/canonical'
import { encodeBasicAuth } from '../../src/cloud/basicAuth'
import { stripVaultRev } from '../../src/sync/versioned/stamps'
import { parseRef } from '../../src/sync/versioned/revisionDoc'
import { SYNC_STATE_KEY, loadSyncState, saveSyncState } from '../../src/cloud/syncState'
import { VERSIONED_SYNC_STATE_KEY } from '../../src/sync/versioned/stateStore'
import { createSyncEnv, edit, sync, converged, drain, type SyncEnv, type SyncPeer, type SyncCallOverrides } from './helpers/syncFixture'
import { expectNoViolations, expectZeroWrite } from './helpers/webdavAssertions'
import { assertAllInvariants, type InvariantOptions } from './helpers/invariants'

const envs: SyncEnv[] = []

afterEach(async () => {
  for (const env of envs.splice(0)) await env.close()
})

async function makeEnv(opts?: Parameters<typeof createSyncEnv>[0]): Promise<SyncEnv> {
  const env = await createSyncEnv(opts)
  envs.push(env)
  return env
}

/** 迁移场景含 syncRoot 之外旧对象只读请求：日志路径前缀默认放开（仍校验根内对象命名空间/引用/加密等不变量）。 */
async function inv(
  env: SyncEnv,
  peers: readonly SyncPeer[],
  opts: Omit<InvariantOptions, 'instances' | 'server'> = {},
): Promise<void> {
  await assertAllInvariants({
    instances: peers,
    server: env.server,
    routing: { allowedPathPrefixes: [''] },
    ...opts,
  })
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

function canonicalVaultHash(vaultJson: string): string {
  try {
    const parsed = JSON.parse(vaultJson) as Vault
    return sha256HexSync(canonicalJson(stripVaultRev(parsed)))
  } catch {
    return sha256HexSync(vaultJson)
  }
}

interface LegacyHost {
  path: string
  reader: VersionedLegacyReader
  loadCalls: number
  events: string[]
  password: string
  setPassword(password: string): void
  hash: string | null
  /** 模拟升级前旧 SourceSyncState.baseSnapshot（仅首次迁移 headDoc 为空时引擎使用） */
  baseSnapshot: string | null
  setVault(vault: Vault, opts?: { password?: string; v3?: boolean }): Promise<string>
  setRaw(bytes: Uint8Array | null): void
  bytes(): Uint8Array | null
}

function createLegacyHost(env: SyncEnv, peer: SyncPeer, events: string[] = []): LegacyHost {
  const path = 'legacy-old-object.bin'
  const host: LegacyHost = {
    path,
    loadCalls: 0,
    events,
    password: peer.password,
    hash: null,
    baseSnapshot: null,
    setPassword(password) { host.password = password },
    async setVault(vault, opts = {}) {
      const password = opts.password ?? host.password
      const base = await createBackupEnvelope(JSON.stringify(vault), password, env.profile)
      const envelope = opts.v3
        ? { ...base, v: 3, sync: { rev: 1, deviceId: 'old-client', baseRev: 0, baseContentHash: '0' } }
        : base
      const bytes = new TextEncoder().encode(JSON.stringify(envelope))
      env.server.seedObject(path, bytes)
      host.hash = canonicalVaultHash(JSON.stringify(vault))
      return host.hash
    },
    setRaw(bytes) {
      if (bytes === null) env.server.deleteObject(path)
      else env.server.seedObject(path, bytes)
    },
    bytes() {
      return env.server.readObject(path)
    },
    reader: {
      async load() {
        host.loadCalls++
        host.events.push('legacy.load')
        const res = await fetch(`${env.server.url()}/${path}`, {
          headers: { Authorization: encodeBasicAuth(peer.cred.username, peer.cred.password) },
        })
        if (res.status === 404 || res.status === 409) {
          await res.arrayBuffer()
          return null
        }
        if (!res.ok) throw new Error(`读取旧格式对象失败（HTTP ${res.status}）`)
        const text = await res.text()
        let envelope: unknown
        try {
          envelope = JSON.parse(text)
        } catch {
          throw new Error('旧格式对象无效：信封 JSON 无法解析')
        }
        const vaultJson = await openBackupEnvelope(envelope, host.password)
        return { vaultJson, hash: canonicalVaultHash(vaultJson), baseSnapshot: host.baseSnapshot }
      },
    },
  }
  return host
}

function legacySync(peer: SyncPeer, host: LegacyHost, overrides: SyncCallOverrides = {}) {
  return peer.sync({ legacy: host.reader, ...overrides })
}

async function listNamespacedKeys(env: SyncEnv): Promise<string[]> {
  return env.server.listKeys(`${env.root}/`, { includeHidden: true })
}

describe('M-01 首次迁移：旧对象解出并作为无父首修订发布，旧对象不动', () => {
  it('v3 旧对象被采纳为 parents=[] 首修订；旧对象字节不变、零删除；下轮零写；旧格式 stamps 为 legacy-import', { timeout: 30_000 }, async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const host = createLegacyHost(env, a)
    const legacyVault = mkVault([mkEntry('x1', { note: 'from-legacy' })], [mkTag('t1', 'Work')])
    await host.setVault(legacyVault, { v3: true })
    const oldBytes = host.bytes()!
    const mark = env.server.mark()
    const res = notBusy(await legacySync(a, host))
    expect(res.action).toBe('uploaded')
    const rootId = res.state.localHead!
    expect(rootId).toBe(res.newRevisionId)
    expect(res.state.pendingPublish).toBe(false)
    expect(res.state.legacyImportedHash).toBe(host.hash)
    expect(res.state.headDoc!.parents).toEqual([])
    expect(res.state.headDoc!.deviceId).toBe(a.deviceId)
    expect(res.state.headDoc!.generation).toBe(1)
    expect(res.state.headDoc!.logicalTime).toBe(1)
    expect(JSON.parse(JSON.stringify(await a.readVault()))).toEqual(legacyVault)
    // 旧对象字节不变、未被删除/改写；新命名空间只有 refs/revisions 布局
    expect(host.bytes()).toEqual(oldBytes)
    expect(env.server.since(mark).some((e) => e.method === 'DELETE' && e.path === host.path)).toBe(false)
    expect(env.server.since(mark).some((e) => e.method === 'PUT' && e.path === host.path)).toBe(false)
    for (const key of await listNamespacedKeys(env)) {
      expect(key.startsWith(`${env.root}/refs/`) || key.startsWith(`${env.root}/revisions/`), key).toBe(true)
    }
    // 首修订内容与 legacy-import 合成戳
    const graph = await env.loadGraph()
    const root: RevisionDoc = graph.nodes.get(rootId)!
    expect(root.parents).toEqual([])
    expect(root.vault.entries.map((e) => e.uuid)).toEqual(['x1'])
    expect(root.stamps.entries['x1']!.present).toEqual({ logicalTime: 1, deviceId: 'legacy-import' })
    expect(root.stamps.tags['t1']!.name).toEqual({ logicalTime: 1, deviceId: 'legacy-import' })
    // 下轮零写；旧对象哈希不变
    const mark2 = env.server.mark()
    const again = notBusy(await legacySync(a, host))
    expect(again.action).toBe('in-sync')
    expectZeroWrite(env.server, mark2)
    expect(again.state.legacyImportedHash).toBe(host.hash)
    await inv(env, [a])
    expectNoViolations(env.server)
  })
})

describe('M-02 首次迁移 + 本地已有未同步改动：本地与旧对象两方合并为首个根修订', () => {
  it('本地 vault 非空且旧对象存在：两个独立根 mergeState(null) 为首根，双方内容不丢、冲突保留', { timeout: 30_000 }, async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const host = createLegacyHost(env, a)
    const legacyVault = mkVault([
      mkEntry('x1', { note: 'legacy-note', order: 1 }),
      mkEntry('legacyOnly', { order: 2 }),
    ])
    await host.setVault(legacyVault)
    const localVault = mkVault([
      mkEntry('x1', { note: 'local-note', order: 1 }),
      mkEntry('localOnly', { order: 3 }),
    ])
    await a.writeVault(localVault)
    const oldBytes = host.bytes()!
    const res = notBusy(await legacySync(a, host))
    expect(res.action).toBe('uploaded')
    expect(res.state.headDoc!.parents).toEqual([])
    expect(res.state.headDoc!.generation).toBe(1)
    expect(res.state.headDoc!.logicalTime).toBe(1)
    const vault = await a.readVault()
    expect(vault.entries.map((e) => e.uuid).sort()).toEqual(['legacyOnly', 'localOnly', 'x1'])
    // 同字段不同值 → 冲突记录保留双方；胜者与最终值一致
    const conflicts = res.state.workingMeta.conflicts
    const xConflict = conflicts.find((c) => c.targetId === 'x1' && c.field === 'note')
    expect(xConflict).toBeDefined()
    expect(JSON.stringify(xConflict)).toContain('local-note')
    expect(JSON.stringify(xConflict)).toContain('legacy-note')
    expect(findEntry(vault, 'x1').note).toBe(xConflict!.sides[xConflict!.winner]!.value)
    expect(res.state.legacyImportedHash).toBe(host.hash)
    expect(host.bytes()).toEqual(oldBytes)
    await inv(env, [a])
    const mark = env.server.mark()
    expect(notBusy(await legacySync(a, host)).action).toBe('in-sync')
    expectZeroWrite(env.server, mark)
  })
  it('本地 vault 空但 workingMeta 带墓碑/冲突：不算空库纯采纳，走两方合并保留本地元数据', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const host = createLegacyHost(env, a)
    const legacyVault = mkVault([mkEntry('x1', { note: 'legacy' })])
    const hash = await host.setVault(legacyVault)
    const initial = await a.readState()
    initial.workingMeta.tombstones.push({
      kind: 'entry',
      id: 'ghost-local',
      stamp: { logicalTime: 7, deviceId: 'dev-a' },
    })
    initial.workingMeta.conflicts.push({
      id: 'local-conflict',
      kind: 'entry',
      targetId: 'x1',
      field: 'note',
      base: null,
      sides: [
        { value: 'side-a', stamp: { logicalTime: 7, deviceId: 'dev-a' } },
        { value: 'side-b', stamp: { logicalTime: 8, deviceId: 'dev-z' } },
      ],
      winner: 1,
      resolved: false,
      resolvedStamp: null,
    })
    await a.writeState(initial)
    const res = notBusy(await legacySync(a, host))
    expect(res.action).toBe('uploaded')
    expect(res.state.headDoc!.parents).toEqual([])
    expect(res.state.legacyImportedHash).toBe(hash)
    // 纯采纳 legacy 会丢弃本地元数据；两方合并须保留墓碑与冲突
    expect(res.state.headDoc!.tombstones).toContainEqual({
      kind: 'entry',
      id: 'ghost-local',
      stamp: { logicalTime: 7, deviceId: 'dev-a' },
    })
    expect(res.state.workingMeta.conflicts.map((c) => c.id)).toContain('local-conflict')
    expect(findEntry(await a.readVault(), 'x1').note).toBe('legacy')
  })
})

describe('M-02b 旧 SourceSyncState.baseSnapshot 三方迁移：单侧改不同字段自动合并 vs 无 base 记冲突', () => {
  const baseVault = () => mkVault([mkEntry('x1', { note: 'base-note', issuer: 'BaseIssuer', order: 1 })])
  const legacyVault = () => mkVault([mkEntry('x1', { note: 'base-note', issuer: 'LegacyIssuer', order: 1 })])
  const localVault = () => mkVault([mkEntry('x1', { note: 'LocalNote', issuer: 'BaseIssuer', order: 1 })])

  it('before-upgrade baseSnapshot 可用：本地改 note、旧对象改 issuer 自动三方合并无冲突', { timeout: 30_000 }, async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const host = createLegacyHost(env, a)
    await host.setVault(legacyVault())
    host.baseSnapshot = JSON.stringify(baseVault())
    await a.writeVault(localVault())
    const oldBytes = host.bytes()!
    const res = notBusy(await legacySync(a, host))
    expect(res.action).toBe('uploaded')
    expect(res.state.headDoc!.parents).toEqual([])
    expect(res.state.workingMeta.conflicts).toEqual([])
    expect(res.state.headDoc!.conflicts).toEqual([])
    const x1 = findEntry(await a.readVault(), 'x1')
    expect(x1.note).toBe('LocalNote')
    expect(x1.issuer).toBe('LegacyIssuer')
    expect(res.state.legacyImportedHash).toBe(host.hash)
    expect(host.bytes()).toEqual(oldBytes)
    await inv(env, [a])
  })

  it.each([
    ['base 缺省', null],
    ['base JSON 损坏', '{bad-base'],
    ['base 结构非法', JSON.stringify({ version: 2, entries: 'bad' })],
  ])('%s：降级两方合并，同场景产生 note/issuer 冲突并保留双方值', async (_label, rawBase) => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const host = createLegacyHost(env, a)
    await host.setVault(legacyVault())
    host.baseSnapshot = rawBase
    await a.writeVault(localVault())
    const oldBytes = host.bytes()!
    const res = notBusy(await legacySync(a, host))
    expect(res.action).toBe('uploaded')
    expect(res.state.headDoc!.parents).toEqual([])
    const conflicts = res.state.workingMeta.conflicts
    const note = conflicts.find((c) => c.kind === 'entry' && c.targetId === 'x1' && c.field === 'note')
    const issuer = conflicts.find((c) => c.kind === 'entry' && c.targetId === 'x1' && c.field === 'issuer')
    expect(note).toBeDefined()
    expect(issuer).toBeDefined()
    expect(note!.base).toBeNull()
    expect(issuer!.base).toBeNull()
    expect(note!.sides.map((side) => side.value).sort()).toEqual(['LocalNote', 'base-note'])
    expect(issuer!.sides.map((side) => side.value).sort()).toEqual(['BaseIssuer', 'LegacyIssuer'])
    expect(res.state.legacyImportedHash).toBe(host.hash)
    expect(host.bytes()).toEqual(oldBytes)
    await inv(env, [a])
  })
})

describe('M-03 旧客户端继续写旧对象：hash 变化时作为无父来源合并，不改旧对象', () => {
  it('迁移后旧对象新增条目/删除项：新 hash 触发合成根合并（缺失不推断删除），更新 legacyImportedHash 且不重复导入', { timeout: 30_000 }, async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const host = createLegacyHost(env, a)
    const v1 = mkVault([mkEntry('x1', { note: 'v1' })])
    const h1 = await host.setVault(v1)
    const first = notBusy(await legacySync(a, host))
    expect(first.action).toBe('uploaded')
    const rootId = first.state.localHead!
    expect(first.state.legacyImportedHash).toBe(h1)
    // 旧客户端写入 v2：新增 oldNew，删除 x1（无墓碑；降级合并不得据此删除 x1）
    const v2 = mkVault([mkEntry('oldNew', { note: 'from-old', order: 5 })])
    const h2 = await host.setVault(v2)
    expect(h2).not.toBe(h1)
    const oldBytesV2 = host.bytes()!
    const res = notBusy(await legacySync(a, host))
    expect(res.action).toBe('merged')
    expect(res.state.localHead).not.toBe(rootId)
    expect(res.state.legacyImportedHash).toBe(h2)
    const vault = await a.readVault()
    expect(findEntry(vault, 'x1').note).toBe('v1')
    expect(findEntry(vault, 'oldNew').note).toBe('from-old')
    expect(res.state.headDoc!.parents).toContain(rootId)
    // 合成旧来源不写入云端 revisions（只落地合并修订）
    expect(env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)).not.toBeNull()
    expect(host.bytes()).toEqual(oldBytesV2)
    // 同 hash 再同步：不重复导入、零写
    const mark = env.server.mark()
    const again = notBusy(await legacySync(a, host))
    expect(again.action).toBe('in-sync')
    expectZeroWrite(env.server, mark)
    expect(again.state.legacyImportedHash).toBe(h2)
    await inv(env, [a])
    expectNoViolations(env.server)
  })
  it('合成旧来源与合并修订 id 碰撞时避让：newId 持续碰撞仍生成唯一合法 id', { timeout: 30_000 }, async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const host = createLegacyHost(env, a)
    await host.setVault(mkVault([mkEntry('x1', { note: 'v1' })]))
    const first = notBusy(await legacySync(a, host))
    const rootId = first.state.localHead!
    await host.setVault(mkVault([mkEntry('x1', { note: 'v1' }), mkEntry('oldNew', { order: 2 })]))
    const res = notBusy(await legacySync(a, host, { newId: () => rootId }))
    expect(res.action).toBe('merged')
    expect(res.newRevisionId).toBeDefined()
    expect(res.newRevisionId).not.toBe(rootId)
    expect(res.state.headDoc!.parents).toEqual([rootId])
    expect(findEntry(await a.readVault(), 'oldNew').uuid).toBe('oldNew')
    const graph = await env.loadGraph()
    expect(graph.nodes.has(res.newRevisionId!)).toBe(true)
    expect(graph.refs.get(a.deviceId)!.head).toBe(res.newRevisionId)
    await inv(env, [a])
  })
})

describe('M-04 旧对象不再变化：仅每轮一次旧对象读取，不重复导入', () => {
  it('连续多轮同步旧 hash 不变：load 每轮调用一次、修订数不增、零写；其他端更新正常纳入', { timeout: 30_000 }, async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const host = createLegacyHost(env, a)
    const vault = mkVault([mkEntry('x1', { note: 'legacy' })])
    const hash = await host.setVault(vault)
    const first = notBusy(await legacySync(a, host))
    const rootId = first.state.localHead!
    const loadsAfterFirst = host.loadCalls
    expect(loadsAfterFirst).toBe(1)
    const nodesBefore = (await env.loadGraph()).nodes.size
    for (let i = 0; i < 3; i++) {
      const mark = env.server.mark()
      const r = notBusy(await legacySync(a, host))
      expect(r.action).toBe('in-sync')
      expectZeroWrite(env.server, mark)
      expect(r.state.legacyImportedHash).toBe(hash)
      expect(host.loadCalls).toBe(loadsAfterFirst + i + 1)
      expect((await env.loadGraph()).nodes.size).toBe(nodesBefore)
    }
    // 其他端正常更新：legacy hash 稳定、旧内容不重复
    const b = env.addPeer('b')
    expect(notBusy(await sync(b)).action).toBe('downloaded')
    await edit(b, (v) => { v.entries.push(mkEntry('b1', { order: 1 })); v.updatedAt = 2001 })
    await sync(b)
    const ra = notBusy(await legacySync(a, host))
    expect(ra.action).toBe('downloaded')
    expect(ra.state.legacyImportedHash).toBe(hash)
    expect(ra.state.localHead).not.toBe(rootId)
    expect(findEntry(await a.readVault(), 'x1').note).toBe('legacy')
    expect(findEntry(await a.readVault(), 'b1').order).toBe(1)
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    await inv(env, [a, b])
  })
})

describe('M-05 顺序：租约获取 → 旧对象读取 → refs/revisions', () => {
  it('legacy.load 在租约内、任何 refs/revisions 请求之前调用，旧对象只读', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const events: string[] = []
    const host = createLegacyHost(env, a, events)
    await host.setVault(mkVault([mkEntry('legacy1')]))
    const lease: SyncLease = {
      async acquire(key): Promise<SyncLeaseHandle | null> {
        events.push('lease.acquire')
        const handle = await a.lease.acquire(key)
        if (handle === null) return null
        return {
          release: async () => {
            events.push('lease.release')
            await handle.release()
          },
        }
      },
    }
    const mark = env.server.mark()
    const res = notBusy(await legacySync(a, host, { lease }))
    expect(res.action).toBe('uploaded')
    expect(events.slice(0, 2)).toEqual(['lease.acquire', 'legacy.load'])
    expect(events.at(-1)).toBe('lease.release')
    const log = env.server.since(mark)
    const legacyGetIdx = log.findIndex((e) => e.method === 'GET' && e.path === host.path)
    const firstSyncRootIdx = log.findIndex((e) => e.path.startsWith(`${env.root}/`))
    expect(legacyGetIdx).toBeGreaterThanOrEqual(0)
    expect(firstSyncRootIdx).toBeGreaterThan(legacyGetIdx)
    expect(log.some((e) => (e.method === 'PUT' || e.method === 'DELETE') && e.path === host.path)).toBe(false)
  })
})

describe('M-06 旧对象损坏/口令不匹配：本轮失败、零云端写、旧对象保留，修复后可继续', () => {
  it('口令错误与损坏信封均在云端写前失败；本地不变、旧对象字节不变；修复后成功迁移', { timeout: 30_000 }, async () => {
    // (a) 旧对象口令与当前同步口令不匹配
    {
      const env = await makeEnv({ password: '旧口令' })
      const a = env.addPeer('a', { password: '新口令' })
      const host = createLegacyHost(env, a)
      await host.setVault(mkVault([mkEntry('x1')]), { password: '旧口令' })
      const oldBytes = host.bytes()!
      const stateBefore = await a.readState()
      const vaultBefore = await a.readVaultJson()
      const mark = env.server.mark()
      await expect(legacySync(a, host)).rejects.toThrow()
      expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
      expect(await a.readState()).toEqual(stateBefore)
      expect(await a.readVaultJson()).toBe(vaultBefore)
      expect(host.bytes()).toEqual(oldBytes)
      // 修复：旧对象以新口令重新封装（旧客户端/迁移修复），同步成功
      await host.setVault(mkVault([mkEntry('x1')]), { password: '新口令' })
      const fixed = notBusy(await legacySync(a, host))
      expect(fixed.action).toBe('uploaded')
      expect(findEntry(await a.readVault(), 'x1').uuid).toBe('x1')
    }
    // (b) 旧对象字节损坏（非信封 JSON）
    {
      const env = await makeEnv()
      const a = env.addPeer('a')
      const host = createLegacyHost(env, a)
      host.setRaw(new TextEncoder().encode('{bad legacy'))
      const oldBytes = host.bytes()!
      const stateBefore = await a.readState()
      const vaultBefore = await a.readVaultJson()
      const mark = env.server.mark()
      await expect(legacySync(a, host)).rejects.toThrow()
      expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
      expect(await a.readState()).toEqual(stateBefore)
      expect(await a.readVaultJson()).toBe(vaultBefore)
      expect(host.bytes()).toEqual(oldBytes)
      await host.setVault(mkVault([mkEntry('y1')]))
      const ok = notBusy(await legacySync(a, host))
      expect(ok.action).toBe('uploaded')
      expect(findEntry(await a.readVault(), 'y1').uuid).toBe('y1')
      await inv(env, [a])
    }
  })
  it('旧对象信封可解密但 vault JSON 非法/结构非法：写前失败、本地不变，修复后继续', { timeout: 30_000 }, async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const host = createLegacyHost(env, a)
    const utf8 = new TextEncoder()
    for (const [label, plain, expected] of [
      ['invalid-json', '{bad vault', 'vault JSON 无法解析'],
      ['invalid-shape', JSON.stringify({ version: 2, entries: 'nope' }), 'vault 结构校验失败'],
    ] as const) {
      const envelope = await createBackupEnvelope(plain, host.password, env.profile)
      host.setRaw(utf8.encode(JSON.stringify(envelope)))
      const stateBefore = await a.readState()
      const vaultBefore = await a.readVaultJson()
      const mark = env.server.mark()
      await expect(legacySync(a, host), label).rejects.toThrow(expected)
      expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
      expect(await a.readState()).toEqual(stateBefore)
      expect(await a.readVaultJson()).toBe(vaultBefore)
    }
    await host.setVault(mkVault([mkEntry('ok1')]))
    expect(notBusy(await legacySync(a, host)).action).toBe('uploaded')
    await inv(env, [a])
  })
})

describe('M-07 等价旧对象与无旧对象场景：不自造无意义修订/空修订', () => {
  it('旧对象与 v2 当前头规范等价：只记录 legacyImportedHash、不新增修订、零写', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const host = createLegacyHost(env, a)
    const vault = mkVault([mkEntry('x1', { note: 'same' })], [mkTag('t1', 'T')])
    await a.writeVault(vault)
    const first = notBusy(await sync(a))
    expect(first.action).toBe('uploaded')
    const headId = first.state.localHead!
    const headRefBytes = env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)!
    const hash = await host.setVault(vault)
    const oldBytes = host.bytes()!
    const mark = env.server.mark()
    const res = notBusy(await legacySync(a, host))
    expect(res.action).toBe('in-sync')
    expect(res.state.localHead).toBe(headId)
    expect(res.state.legacyImportedHash).toBe(hash)
    expectZeroWrite(env.server, mark)
    expect(env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)).toEqual(headRefBytes)
    expect(host.bytes()).toEqual(oldBytes)
    expect((await env.loadGraph()).nodes.size).toBe(1)
    expect(parseRef(headRefBytes)!.head).toBe(headId)
    const mark2 = env.server.mark()
    const again = notBusy(await legacySync(a, host))
    expect(again.action).toBe('in-sync')
    expect(again.state.legacyImportedHash).toBe(hash)
    expectZeroWrite(env.server, mark2)
  })

  it('旧对象不存在：本地非空以首修订发布；本地空库 in-sync 零写且无空修订', async () => {
    {
      const env = await makeEnv()
      const a = env.addPeer('a')
      const host = createLegacyHost(env, a)
      await a.writeVault(mkVault([mkEntry('n1')]))
      const res = notBusy(await legacySync(a, host))
      expect(res.action).toBe('uploaded')
      expect(res.state.headDoc!.parents).toEqual([])
      expect(res.state.legacyImportedHash).toBeNull()
      expect(host.loadCalls).toBe(1)
    }
    {
      const env = await makeEnv()
      const a = env.addPeer('a')
      const host = createLegacyHost(env, a)
      const mark = env.server.mark()
      const res = notBusy(await legacySync(a, host))
      expect(res.action).toBe('in-sync')
      expect(res.state.localHead).toBeNull()
      expect(res.state.headDoc).toBeNull()
      expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
      expect((await env.loadGraph()).nodes.size).toBe(0)
      expect(host.loadCalls).toBe(1)
    }
  })
})

describe('pull 模式下的旧格式导入：零云写、pending 发布', () => {
  it('pull 空本地采纳旧对象：pending 根修订 + 应用旧 vault、零 put/delete；apply 补发布', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const host = createLegacyHost(env, a)
    const legacyVault = mkVault([mkEntry('x1', { note: 'legacy-pull' })], [mkTag('t1', 'T')])
    const hash = await host.setVault(legacyVault)
    const oldBytes = host.bytes()!
    const mark = env.server.mark()
    const pulled = notBusy(await legacySync(a, host, { mode: 'pull' }))
    expect(pulled.action).toBe('pending')
    expect(pulled.state.pendingPublish).toBe(true)
    expect(pulled.applied).toBe(true)
    expect(pulled.state.legacyImportedHash).toBe(hash)
    expect(pulled.state.headDoc!.parents).toEqual([])
    expect(pulled.state.headDoc!.stamps.entries['x1']!.present).toEqual({ logicalTime: 1, deviceId: 'legacy-import' })
    expect(JSON.parse(JSON.stringify(await a.readVault()))).toEqual(legacyVault)
    expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
    expect(env.server.readObject(`${env.root}/revisions/${pulled.state.localHead}.rev`)).toBeNull()
    expect(host.bytes()).toEqual(oldBytes)
    const applied = notBusy(await legacySync(a, host))
    expect(applied.action).toBe('uploaded')
    expect(applied.state.pendingPublish).toBe(false)
    expect(applied.state.legacyImportedHash).toBe(hash)
    expect(env.server.readObject(`${env.root}/revisions/${applied.state.localHead}.rev`)).not.toBeNull()
    expect(host.bytes()).toEqual(oldBytes)
    const mark2 = env.server.mark()
    expect(notBusy(await legacySync(a, host)).action).toBe('in-sync')
    expectZeroWrite(env.server, mark2)
  })

  it('pull 本地非空 + 旧对象：两方合并为 pending 根修订并应用合并后 vault、零云写', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const host = createLegacyHost(env, a)
    await host.setVault(mkVault([mkEntry('legacyOnly', { order: 1 })]))
    await a.writeVault(mkVault([mkEntry('localOnly', { order: 2 })]))
    const stateBefore = await a.readState()
    const vaultBefore = await a.readVaultJson()
    // 应用失败：原空 head + pendingApplyDoc 已两步落盘但 vault 未应用、零云写
    const mark = env.server.mark()
    await expect(
      legacySync(a, host, { mode: 'pull', applyVaultJson: async () => { throw new Error('pull apply boom') } }),
    ).rejects.toThrow('pull apply boom')
    expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
    const afterFail = await a.readState()
    expect(afterFail.pendingPublish).toBe(false)
    expect(afterFail.localHead).toBeNull()
    expect(afterFail.pendingApplyDoc).not.toBeNull()
    expect(afterFail.pendingApplyDoc!.parents).toEqual([])
    expect(afterFail.pendingApplyLegacyHash).not.toBeNull()
    expect(await a.readVaultJson()).toBe(vaultBefore)
    // 重试 pull：入口按基线 hash 重放应用并晋升 pending（旧对象目标 hash 随晋升写入）→ in-sync
    const pulled = notBusy(await legacySync(a, host, { mode: 'pull' }))
    expect(pulled.action).toBe('in-sync')
    expect(pulled.applied).toBe(true)
    expect(pulled.state.pendingPublish).toBe(true)
    expect(pulled.state.pendingApplyDoc).toBeNull()
    expect(pulled.state.headDoc!.parents).toEqual([])
    expect(pulled.state.legacyImportedHash).not.toBeNull()
    const vault = await a.readVault()
    expect(vault.entries.map((e) => e.uuid).sort()).toEqual(['legacyOnly', 'localOnly'])
    expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
    expect(stateBefore.localHead).toBeNull()
    expect(vaultBefore).not.toBe(JSON.stringify(vault))
    const applied = notBusy(await legacySync(a, host))
    expect(applied.state.pendingPublish).toBe(false)
    expect(findEntry(await a.readVault(), 'legacyOnly').uuid).toBe('legacyOnly')
  })

  it('pull 已有头 + 旧对象变化：合成旧来源并入 pending 合并修订、零云写、更新 hash；apply 发布', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const host = createLegacyHost(env, a)
    const v1 = mkVault([mkEntry('x1', { note: 'v1' })])
    await host.setVault(v1)
    const first = notBusy(await legacySync(a, host))
    const head1 = first.state.localHead!
    const v2 = mkVault([mkEntry('x1', { note: 'v1' }), mkEntry('oldNew', { order: 3 })])
    const hash2 = await host.setVault(v2)
    const oldBytes = host.bytes()!
    const mark = env.server.mark()
    const pulled = notBusy(await legacySync(a, host, { mode: 'pull' }))
    expect(pulled.action).toBe('merged')
    expect(pulled.applied).toBe(true)
    expect(pulled.state.pendingPublish).toBe(true)
    expect(pulled.state.legacyImportedHash).toBe(hash2)
    expect(pulled.state.localHead).not.toBe(head1)
    expect(pulled.state.headDoc!.parents).toEqual([head1])
    expect(findEntry(await a.readVault(), 'oldNew').order).toBe(3)
    expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
    expect(env.server.readObject(`${env.root}/revisions/${pulled.state.localHead}.rev`)).toBeNull()
    expect(host.bytes()).toEqual(oldBytes)
    const applied = notBusy(await legacySync(a, host))
    expect(applied.state.pendingPublish).toBe(false)
    expect(applied.state.legacyImportedHash).toBe(hash2)
    expect(findEntry(await a.readVault(), 'oldNew').order).toBe(3)
  })
})

describe('J-06 旧 SourceSyncState 记录保留与 v2 状态分键共存', () => {
  it('首次启用 v2：旧状态键原样保留、新状态独立读写；回退旧路径仍读旧状态；再启用 v2 续用 localHead', { timeout: 30_000 }, async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(mkVault([mkEntry('x1', { note: 'new-v2' })]))
    const oldState = {
      lastKnownRemoteRev: 7,
      baseSnapshot: JSON.stringify(mkVault([mkEntry('legacy-old', { note: 'old' })])),
    }
    await saveSyncState(a.storage, a.sourceId, oldState)
    const rawOldBefore = await a.storage.get(SYNC_STATE_KEY)
    expect(rawOldBefore).not.toBeNull()

    const r1 = notBusy(await sync(a))
    expect(r1.action).toBe('uploaded')
    const head1 = (await a.readState()).localHead!
    // 旧 SourceSyncState 原样保留（分键、不被覆盖）
    expect(await a.storage.get(SYNC_STATE_KEY)).toBe(rawOldBefore)
    expect(await loadSyncState(a.storage, a.sourceId)).toEqual(oldState)
    // 新 v2 状态独立写入另一个键
    const rawV2 = await a.storage.get(VERSIONED_SYNC_STATE_KEY)
    expect(rawV2).not.toBeNull()
    expect(rawV2).not.toBe(rawOldBefore)
    expect(rawV2).toContain(head1)

    // 旧路径（读取旧状态）不受影响：模拟回退开关仅读写旧键，v2 命名空间保持原样
    await saveSyncState(a.storage, a.sourceId, { ...oldState, lastKnownRemoteRev: 8 })
    expect(await a.storage.get(VERSIONED_SYNC_STATE_KEY)).toBe(rawV2)
    // 再次启用 v2：续用既有 localHead，不重复导入、不新增修订
    const mark = env.server.mark()
    expect(notBusy(await sync(a)).action).toBe('in-sync')
    expect((await a.readState()).localHead).toBe(head1)
    expectZeroWrite(env.server, mark)
    expect(await a.storage.get(VERSIONED_SYNC_STATE_KEY)).toBe(rawV2)
  })
})
