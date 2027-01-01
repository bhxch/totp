// packages/core/test/versionedSync/multiSource.test.ts
// Task 13：多源 core 接线（L-01..L-07）——版本化 primary 编排 + 旧 replica 收敛复用。
import { afterEach, describe, expect, it } from 'vitest'
import { MockWebdav, type RequestLogEntry } from './helpers/mockWebdav'
import { expectNoViolations, expectZeroWrite } from './helpers/webdavAssertions'
import {
  createBackupEnvelope,
  createSyncEnvelope,
  openBackupEnvelope,
  type KdfProfile,
} from '../../src/backup/envelope'
import { normalizeSourceRoles, type BackupSource } from '../../src/backup/sources'
import { CloudHttpError, type CloudBackend, type CloudCred, type WebdavCred } from '../../src/cloud/backend'
import { createWebdavBackend } from '../../src/cloud/webdav'
import { contentHashVault } from '../../src/cloud/canonical'
import {
  syncMultipleTargets,
  syncReplicaTargets,
  type MultiTargetInput,
  type TargetResult,
} from '../../src/cloud/multiTarget'
import {
  SYNC_STATE_KEY, loadSyncState, saveSyncState, type SourceSyncState,
} from '../../src/cloud/syncState'
import { createSyncStore, resolveSyncRoot } from '../../src/cloud/syncStore'
import { resolveObjectPath } from '../../src/cloud/targetPath'
import type { OtpEntry } from '../../src/model'
import { createMemoryStorage } from '../../src/storage/memory'
import { runVersionedSync, type VersionedLegacyReader } from '../../src/sync/versioned/engine'
import { MemorySyncLease } from '../../src/sync/versioned/lease'
import {
  isVersionedPrimaryEligible,
  syncVersionedPrimaryAndReplicas,
  type SyncVersionedPrimaryAndReplicasOpts,
  type VersionedPrimaryTarget,
} from '../../src/sync/versioned/primaryMultiTarget'
import { emptyVersionedSyncState } from '../../src/sync/versioned/stateStore'
import type { SyncLease, SyncStore, VersionedSyncState } from '../../src/sync/versioned/types'

const PASSWORD = '同步口令'
const PROFILE: KdfProfile = 'fast'
const DAV_PASS = 'dav-pass'
const DEV_A = 'dev-a'
const DEV_B = 'dev-b'
const ENC = new TextEncoder()

const activeMocks: MockWebdav[] = []
afterEach(async () => {
  for (const m of activeMocks.splice(0)) await m.close()
})

async function startMock(): Promise<MockWebdav> {
  const mock = new MockWebdav({
    users: { primary: DAV_PASS, replica1: DAV_PASS, replica2: DAV_PASS },
  })
  await mock.start()
  activeMocks.push(mock)
  return mock
}

const e = (uuid: string, over: Partial<OtpEntry> = {}): OtpEntry => ({
  uuid, type: 'totp', issuer: 'I', label: uuid, secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6,
  period: 30, tagIds: [], order: 0, createdAt: 1, updatedAt: 1, ...over,
})
const v = (entries: OtpEntry[], updatedAt = 1): string => JSON.stringify({ version: 2, entries, tags: [], updatedAt })
const emptyVault = (): string => v([])
const uuidsOf = (json: string): string[] =>
  (JSON.parse(json) as { entries: Array<{ uuid: string }> }).entries.map((x) => x.uuid).sort()

const emptySourceState = (): SourceSyncState => ({ lastKnownRemoteRev: null, baseSnapshot: null })
const revState = (lastKnownRemoteRev: number | null, baseSnapshot: string | null): SourceSyncState =>
  ({ lastKnownRemoteRev, baseSnapshot })

function src(
  id: string,
  kind: BackupSource['kind'],
  role: BackupSource['role'],
  over: Partial<BackupSource> = {},
): BackupSource {
  return { id, kind, name: id, retention: { type: 'overwrite' }, enabled: true, role, ...over }
}

interface WebdavEnv {
  id: string
  cred: WebdavCred
  backend: CloudBackend
  store: SyncStore
  source: BackupSource
  path: string
  root: string
}

function makeEnv(
  mock: MockWebdav,
  opts: { id: string; username: string; objectPath: string; role: BackupSource['role']; sourceOver?: Partial<BackupSource> },
): WebdavEnv {
  const cred: WebdavCred = {
    backend: 'webdav',
    serverUrl: mock.url(),
    username: opts.username,
    password: DAV_PASS,
    objectPath: opts.objectPath,
  }
  return {
    id: opts.id,
    cred,
    backend: createWebdavBackend(cred),
    store: createSyncStore(cred),
    source: src(opts.id, 'webdav', opts.role, opts.sourceOver),
    path: resolveObjectPath(cred),
    root: resolveSyncRoot(cred),
  }
}

function makePrimaryEnv(mock: MockWebdav): WebdavEnv {
  return makeEnv(mock, {
    id: 'primary', username: 'primary', objectPath: 'cloud/primary.totpbackup', role: 'primary',
  })
}

function makeReplicaEnv(mock: MockWebdav, n: 1 | 2): WebdavEnv {
  return makeEnv(mock, {
    id: `rep${n}`, username: `replica${n}`, objectPath: `cloud/replica${n}.totpbackup`, role: 'replica',
  })
}

function primaryTarget(env: WebdavEnv): VersionedPrimaryTarget {
  return { key: env.id, source: env.source, cred: env.cred, backend: env.backend }
}

function replicaTarget(
  env: WebdavEnv,
  state: SourceSyncState = emptySourceState(),
  over: Partial<MultiTargetInput> = {},
): MultiTargetInput {
  return { key: env.id, backend: env.backend, path: env.path, source: env.source, state, ...over }
}

function makeLegacyReader(
  env: WebdavEnv,
  password = PASSWORD,
): { reader: VersionedLegacyReader; calls: () => number } {
  let calls = 0
  return {
    calls: () => calls,
    reader: {
      async load() {
        calls++
        const bytes = await env.backend.get(env.path)
        if (bytes === null) return null
        const envelope = JSON.parse(new TextDecoder().decode(bytes)) as unknown
        const vaultJson = await openBackupEnvelope(envelope, password)
        return { vaultJson, hash: await contentHashVault(vaultJson) }
      },
    },
  }
}

function stateBox() {
  const states = new Map<string, VersionedSyncState>()
  const loadedIds: string[] = []
  const savedIds: string[] = []
  return {
    states,
    loadedIds,
    savedIds,
    load: async (id: string): Promise<VersionedSyncState> => {
      loadedIds.push(id)
      return states.get(id) ?? emptyVersionedSyncState()
    },
    save: async (id: string, state: VersionedSyncState): Promise<void> => {
      savedIds.push(id)
      states.set(id, state)
    },
  }
}

function localBox(initial: string) {
  let current = initial
  const applied: string[] = []
  return {
    get: (): string => current,
    setCurrent: (json: string): void => { current = json },
    applied,
    apply: async (json: string): Promise<void> => {
      applied.push(json)
      current = json
    },
  }
}

function idGen(prefix: string): () => string {
  let n = 0
  return () => `${prefix}-${++n}`
}

async function orchestrate(opts: {
  primaryEnv: WebdavEnv
  replicas: MultiTargetInput[]
  vault: ReturnType<typeof localBox>
  states: ReturnType<typeof stateBox>
  legacy?: VersionedLegacyReader
  lease?: SyncLease
  mode?: 'apply' | 'pull'
  newId?: () => string
  now?: () => number
  deviceId?: string
  onConflictBackup?: SyncVersionedPrimaryAndReplicasOpts['onConflictBackup']
}) {
  return syncVersionedPrimaryAndReplicas({
    primary: primaryTarget(opts.primaryEnv),
    replicas: opts.replicas,
    store: opts.primaryEnv.store,
    vaultJson: opts.vault.get(),
    password: PASSWORD,
    profile: PROFILE,
    deviceId: opts.deviceId ?? DEV_A,
    lease: opts.lease ?? new MemorySyncLease(),
    now: opts.now ?? (() => 1000),
    newId: opts.newId ?? idGen('a'),
    loadVersionedState: opts.states.load,
    saveVersionedState: opts.states.save,
    applyVaultJson: opts.vault.apply,
    legacy: opts.legacy,
    mode: opts.mode,
    onConflictBackup: opts.onConflictBackup,
  })
}

/** 以 v3 信封预置远端（另一设备写入形态），baseContentHash 可注入错误值构造降级合并 */
async function sealedRemote(rev: number, content: string, baseContentHash?: string): Promise<Uint8Array> {
  const envelope = await createSyncEnvelope(content, PASSWORD, PROFILE, {
    rev,
    deviceId: DEV_B,
    baseRev: rev - 1,
    baseContentHash: baseContentHash ?? (await contentHashVault(content)),
  })
  return ENC.encode(JSON.stringify(envelope))
}

async function expectOpensTo(bytes: Uint8Array, expected: string): Promise<void> {
  const envelope = JSON.parse(new TextDecoder().decode(bytes)) as unknown
  expect(await openBackupEnvelope(envelope, PASSWORD)).toBe(expected)
}

function envelopeKdfProfile(bytes: Uint8Array): string {
  return (JSON.parse(new TextDecoder().decode(bytes)) as { kdf: { profile: string } }).kdf.profile
}

function envelopeSyncHeader(bytes: Uint8Array): { v: number; sync: { rev: number; deviceId: string } } {
  return JSON.parse(new TextDecoder().decode(bytes)) as { v: number; sync: { rev: number; deviceId: string } }
}

interface FakeBackend extends CloudBackend {
  map: Map<string, Uint8Array>
  puts: string[]
  gets: string[]
}

function fakeBackend(initial?: { path: string; bytes: Uint8Array }): FakeBackend {
  const map = new Map<string, Uint8Array>()
  if (initial) map.set(initial.path, initial.bytes)
  const backend: FakeBackend = {
    id: 'webdav',
    map,
    puts: [],
    gets: [],
    async put(path, data) {
      backend.puts.push(path)
      map.set(path, new Uint8Array(data))
    },
    async get(path) {
      backend.gets.push(path)
      return map.get(path) ?? null
    },
    async delete(path) {
      map.delete(path)
    },
    async exists(path) {
      backend.gets.push(path)
      return map.has(path)
    },
  }
  return backend
}

interface FakeSyncStore extends SyncStore {
  map: Map<string, Uint8Array>
  puts: string[]
}

function fakeSyncStore(): FakeSyncStore {
  const map = new Map<string, Uint8Array>()
  const store: FakeSyncStore = {
    map,
    puts: [],
    async list(prefix) {
      return [...map.keys()].filter((k) => k.startsWith(prefix))
    },
    async get(key) {
      return map.get(key) ?? null
    },
    async put(key, data) {
      store.puts.push(key)
      map.set(key, new Uint8Array(data))
    },
    async delete(key) {
      map.delete(key)
    },
  }
  return store
}

const FAKE_CRED: CloudCred = {
  backend: 'webdav', serverUrl: 'http://example.invalid', username: 'u', password: 'p',
}

describe('isVersionedPrimaryEligible（L-03 路由矩阵）', () => {
  const base = (over: Partial<BackupSource> = {}): BackupSource => src('s', 'webdav', 'primary', over)

  it.each(['webdav', 's3', 'gdrive', 'onedrive', 'gist'] as const)(
    '白名单 provider %s + enabled+primary+overwrite+lease → true',
    (provider) => {
      expect(isVersionedPrimaryEligible(base({ kind: provider }), provider, true)).toBe(true)
    },
  )

  it.each<[string, BackupSource, string, boolean]>([
    ['keep 保留', base({ retention: { type: 'keep', n: 3 } }), 'webdav', true],
    ['replica 角色', base({ role: 'replica' }), 'webdav', true],
    ['disabled', base({ enabled: false }), 'webdav', true],
    ['无租约', base(), 'webdav', false],
    ['非白名单 provider', base(), 'dropbox', true],
    ['local 源', base({ kind: 'local' }), 'local', true],
    ['local 源即使 provider 白名单也 false', base({ kind: 'local' }), 'webdav', true],
  ])('%s → false', (_name, source, providerId, hasLease) => {
    expect(isVersionedPrimaryEligible(source, providerId, hasLease)).toBe(false)
  })
})

describe('syncVersionedPrimaryAndReplicas（L-01/L-02 v2 primary + 旧 replica 收敛）', () => {
  it('v2 primary 三方合并落地后，replica 旧单对象收到最终合并 vault；命名空间与客户端请求严格隔离', { timeout: 30_000 }, async () => {
    const mock = await startMock()
    const primaryEnv = makePrimaryEnv(mock)
    const rep1 = makeReplicaEnv(mock, 1)
    const rep2 = makeReplicaEnv(mock, 2)

    // 设备 A 先上传基线条目 a（v2 根修订 a-1）
    const baseVault = v([e('a', { label: 'base' })], 10)
    const statesA = stateBox()
    const vaultA = localBox(baseVault)
    const idA = idGen('a')
    const r0 = await orchestrate({ primaryEnv, replicas: [], vault: vaultA, states: statesA, newId: idA })
    expect(r0.primaryResult).toMatchObject({ action: 'uploaded' })
    expect(r0.replica).toBeNull()

    // 设备 B 从同一基线新增条目 b → 上传修订 b-1（refs/dev-b.json）
    const baseStateB = structuredClone(statesA.states.get('primary')!) as VersionedSyncState
    const vaultB = v([e('a', { label: 'base' }), e('b')], 20)
    let stateB: VersionedSyncState | undefined
    const rB = await runVersionedSync({
      sourceId: 'primary',
      store: primaryEnv.store,
      lease: new MemorySyncLease(),
      password: PASSWORD,
      profile: PROFILE,
      deviceId: DEV_B,
      now: () => 2000,
      newId: idGen('b'),
      loadState: async () => baseStateB,
      saveState: async (s) => { stateB = s },
      loadVaultJson: async () => vaultB,
      applyVaultJson: async () => {},
    })
    expect(stateB).toBeDefined()
    expect(rB).toMatchObject({ action: 'uploaded' })

    // 设备 A 本地新增条目 c → 编排：v2 合并 a+b+c 落地本地，再收敛到两 replica 旧单对象
    const vaultA2 = localBox(v([e('a', { label: 'base' }), e('c')], 30))
    const legacy = makeLegacyReader(primaryEnv)
    const copies: Array<{ key: string; bytes: Uint8Array }> = []
    const r = await orchestrate({
      primaryEnv,
      replicas: [replicaTarget(rep1), replicaTarget(rep2)],
      vault: vaultA2,
      states: statesA,
      legacy: legacy.reader,
      newId: idA,
      now: () => 3000,
      onConflictBackup: (key, bytes) => { copies.push({ key, bytes }) },
    })

    // primary v2 合并结果
    expect(r.primaryResult).not.toBeNull()
    expect(r.primaryResult && 'action' in r.primaryResult ? r.primaryResult.action : null).toBe('merged')
    if (r.primaryResult === null || r.primaryResult.action === 'busy') throw new Error('primary 应成功合并')
    expect(r.primaryResult.applied).toBe(true)
    expect(r.primaryResult.state.headDoc).not.toBeNull()
    expect(uuidsOf(JSON.stringify(r.primaryResult.state.headDoc!.vault))).toEqual(['a', 'b', 'c'])
    const mergedJson = JSON.stringify(r.primaryResult.state.headDoc!.vault)
    expect(r.finalVaultJson).toBe(mergedJson)
    expect(vaultA2.get()).toBe(mergedJson)
    expect(vaultA2.applied).toEqual([mergedJson]) // 仅 primary 落地一次，replica 未再改动 final
    expect(r.adopted).toBe(true)
    expect(copies).toEqual([])

    // replica 旧单对象收到最终合并 vault（v3 信封 rev=1，profile 透传 fast）
    expect(r.replica).not.toBeNull()
    for (const env of [rep1, rep2]) {
      const oldObj = mock.readObject(env.path)!
      expect(oldObj).not.toBeNull()
      await expectOpensTo(oldObj, mergedJson)
      expect(envelopeSyncHeader(oldObj)).toMatchObject({ v: 3, sync: { rev: 1, deviceId: DEV_A } })
      expect(envelopeKdfProfile(oldObj)).toBe(PROFILE)
      expect(r.replica!.results.find((x) => x.key === env.id)!.outcome).toMatchObject({
        action: 'uploaded',
        remoteRev: null,
        newRev: 1,
      })
      expect(r.replica!.states[env.id]).toEqual({ lastKnownRemoteRev: 1, baseSnapshot: mergedJson })
      // replica 不出现 refs/revisions 命名空间
      expect(mock.listKeys(`${env.path}.sync`)).toEqual([])
    }

    // primary syncRoot 仅含 refs/revisions，且不含 replica 写入；旧单对象未被 v2 写入（L-02）
    const primaryKeys = mock.listKeys(primaryEnv.root)
    expect(primaryKeys.some((k) => k.includes('/refs/dev-a.json'))).toBe(true)
    expect(primaryKeys.some((k) => k.includes('/refs/dev-b.json'))).toBe(true)
    expect(primaryKeys.some((k) => k.includes('/revisions/'))).toBe(true)
    expect(primaryKeys.every((k) => k.includes('/refs/') || k.includes('/revisions/'))).toBe(true)
    expect(mock.readObject(primaryEnv.path)).toBeNull()
    const allKeys = mock.listKeys()
    expect(allKeys.filter((k) => /replica[12]\.totpbackup\.sync/.test(k))).toEqual([])
    const allRefRevKeys = allKeys.filter((k) => /(?:^|\/)(?:refs|revisions)\//.test(k))
    expect(allRefRevKeys.every((k) => k.startsWith(`${primaryEnv.root}/`))).toBe(true)

    // 请求日志隔离：replica 客户端只触碰自己的旧单对象路径；primary syncRoot 只被 primary 客户端访问
    const replicaClients = new Set(['replica1', 'replica2'])
    const replicaLogs = mock.log.filter((x) => x.client !== null && replicaClients.has(x.client))
    expect(replicaLogs.length).toBeGreaterThan(0)
    for (const entry of replicaLogs) {
      const expected = entry.client === 'replica1' ? rep1.path : rep2.path
      // 允许目标对象自身请求与父目录 MKCOL；不得触碰其他 replica 对象或 primary 命名空间
      const ancestorMkcol = entry.method === 'MKCOL' && expected.startsWith(`${entry.path}/`)
      expect(entry.path === expected || ancestorMkcol).toBe(true)
      expect(entry.path.startsWith(primaryEnv.root)).toBe(false)
    }
    const primaryRootLogs = mock.log.filter((x) => x.path === primaryEnv.root || x.path.startsWith(`${primaryEnv.root}/`))
    expect(primaryRootLogs.length).toBeGreaterThan(0)
    expect(primaryRootLogs.every((x) => x.client === 'primary')).toBe(true)
    const oldPrimaryWrites = mock.log.filter((x) => x.path === primaryEnv.path && x.method === 'PUT')
    expect(oldPrimaryWrites).toEqual([])

    // 状态/回调传播：版本化状态只按 primary key 读写；legacy 仅 primary 调用一次（replica 不触发）
    expect([...new Set(statesA.loadedIds)]).toEqual(['primary'])
    expect([...new Set(statesA.savedIds)]).toEqual(['primary'])
    expect(legacy.calls()).toBe(1)
    expectNoViolations(mock)
  })

  it('legacy 旧对象仅读导入（L-02/L-04）：新 primary 首轮导入旧对象为根修订，旧对象字节保持不变', { timeout: 30_000 }, async () => {
    const mock = await startMock()
    // 角色切换：new 成为 primary，原 old（旧命名空间）降为 replica
    const oldEnv = makeEnv(mock, {
      id: 'old', username: 'replica1', objectPath: 'cloud/old.totpbackup', role: 'primary',
    })
    const newEnv = makeEnv(mock, {
      id: 'new', username: 'primary', objectPath: 'cloud/new.totpbackup', role: 'replica',
    })
    const normalized = normalizeSourceRoles([newEnv.source, oldEnv.source])
    expect(normalized.map((s) => [s.id, s.role])).toEqual([['new', 'primary'], ['old', 'replica']])
    newEnv.source = normalized[0]!
    oldEnv.source = normalized[1]!

    // 旧 primary 的 v2 命名空间遗留哨兵（不得自动迁移/触碰）
    mock.seedObject(`${oldEnv.root}/sentinel`, 'leave-me')
    // 新 primary 旧单对象存在旧格式内容
    const legacyVault = v([e('legacy')], 5)
    const legacyBytes = ENC.encode(JSON.stringify(await createBackupEnvelope(legacyVault, PASSWORD, PROFILE)))
    mock.seedObject(newEnv.path, legacyBytes)

    const states = stateBox()
    const vault = localBox(emptyVault())
    const legacy = makeLegacyReader(newEnv)
    const r = await orchestrate({
      primaryEnv: newEnv,
      replicas: [replicaTarget(oldEnv)],
      vault,
      states,
      legacy: legacy.reader,
      newId: idGen('n'),
    })

    expect(r.primaryResult && 'action' in r.primaryResult ? r.primaryResult.action : null).toBe('uploaded')
    expect(uuidsOf(r.finalVaultJson)).toEqual(['legacy'])
    expect(vault.applied).toEqual([r.finalVaultJson])
    expect(r.adopted).toBe(true)
    // 旧对象原字节不变，v2 未对其 PUT（迁移仅读）
    expect(Buffer.from(mock.readObject(newEnv.path)!).equals(Buffer.from(legacyBytes))).toBe(true)
    expect(mock.log.filter((x) => x.path === newEnv.path && x.method === 'PUT')).toEqual([])
    expect(mock.listKeys(newEnv.root).some((k) => k.includes('/refs/dev-a.json'))).toBe(true)
    expect(mock.listKeys(newEnv.root).some((k) => k.includes('/revisions/'))).toBe(true)
    // 降级 replica（旧 primary）只写自己的旧单对象路径；旧 v2 命名空间仅剩余哨兵
    await expectOpensTo(mock.readObject(oldEnv.path)!, r.finalVaultJson)
    expect(mock.listKeys(oldEnv.root)).toEqual([`${oldEnv.root}/sentinel`])
    expect(mock.readObject(`${oldEnv.root}/sentinel`)!.byteLength).toBe('leave-me'.length)
    expectNoViolations(mock)
  })
})

describe('syncVersionedPrimaryAndReplicas（失败/忙/模式语义）', () => {
  it('primary busy（未取得租约）→ 零请求零写入零 replica 同步', async () => {
    const mock = await startMock()
    const primaryEnv = makePrimaryEnv(mock)
    const rep1 = makeReplicaEnv(mock, 1)
    const lease = new MemorySyncLease()
    const held = await lease.acquire('primary')
    expect(held).not.toBeNull()
    const states = stateBox()
    const vault = localBox(v([e('a')]))
    const legacy = makeLegacyReader(primaryEnv)
    try {
      const r = await orchestrate({
        primaryEnv,
        replicas: [replicaTarget(rep1)],
        vault,
        states,
        legacy: legacy.reader,
        lease,
      })
      expect(r.primaryResult).toEqual({ action: 'busy' })
      expect(r.replica).toBeNull()
      expect(r.primaryError).toBeUndefined()
      expect(r.finalVaultJson).toBe(v([e('a')]))
      expect(r.adopted).toBe(false)
      expect(mock.log).toEqual([])
      expect(vault.applied).toEqual([])
      expect(states.loadedIds).toEqual([])
      expect(states.savedIds).toEqual([])
      expect(legacy.calls()).toBe(0)
    } finally {
      await held!.release()
    }
  })

  it('primary 失败（HTTP 500）→ 不吞错（primaryError/status），replica 仍按本地 vault 收敛', { timeout: 30_000 }, async () => {
    const mock = await startMock()
    const primaryEnv = makePrimaryEnv(mock)
    const rep1 = makeReplicaEnv(mock, 1)
    const localVault = v([e('a')])
    const stale = v([e('x')])
    // replica 远端停留旧内容 rev2（state 基线=stale）
    mock.seedObject(rep1.path, await sealedRemote(2, stale))
    mock.control.inject({
      match: { method: 'PROPFIND', path: primaryEnv.root, client: 'primary', occurrence: 'every' },
      action: { type: 'status', status: 500 },
    })
    const states = stateBox()
    const vault = localBox(localVault)
    const legacy = makeLegacyReader(primaryEnv)
    const r = await orchestrate({
      primaryEnv,
      replicas: [replicaTarget(rep1, revState(2, stale))],
      vault,
      states,
      legacy: legacy.reader,
      newId: idGen('a'),
    })

    expect(r.primaryResult).toBeNull()
    expect(r.primaryError).toContain('HTTP 500')
    expect(r.primaryErrorStatus).toBe(500)
    expect(r.replica).not.toBeNull()
    const repRes = r.replica!.results.find((x) => x.key === 'rep1') as TargetResult
    expect(repRes.outcome).toMatchObject({ action: 'uploaded', remoteRev: 2, newRev: 3 })
    await expectOpensTo(mock.readObject(rep1.path)!, localVault)
    expect(r.replica!.states['rep1']).toEqual({ lastKnownRemoteRev: 3, baseSnapshot: localVault })
    expect(r.finalVaultJson).toBe(localVault)
    expect(r.adopted).toBe(false)
    // primary 失败不改本地、不落版本化状态、不写 primary 命名空间
    expect(vault.applied).toEqual([])
    expect(states.savedIds).toEqual([])
    expect(mock.listKeys(primaryEnv.root)).toEqual([])
    expect(legacy.calls()).toBe(1)
  })

  it('primary 失败（普通 Error）且无 replica → 返回 primaryError、replica null、final=本地入参', async () => {
    const store = fakeSyncStore()
    store.list = async () => {
      throw new Error('primary 网络错误')
    }
    const backend = fakeBackend()
    const states = stateBox()
    const vault = localBox(v([e('a')]))
    const source = src('primary', 'webdav', 'primary')
    const r = await syncVersionedPrimaryAndReplicas({
      primary: { key: 'primary', source, cred: FAKE_CRED, backend },
      replicas: [],
      store,
      vaultJson: vault.get(),
      password: PASSWORD,
      profile: PROFILE,
      deviceId: DEV_A,
      lease: new MemorySyncLease(),
      newId: idGen('a'),
      loadVersionedState: states.load,
      saveVersionedState: states.save,
      applyVaultJson: vault.apply,
    })
    expect(r.primaryResult).toBeNull()
    expect(r.primaryError).toBe('primary 网络错误')
    expect(r.primaryErrorStatus).toBeUndefined()
    expect(r.replica).toBeNull()
    expect(r.finalVaultJson).toBe(v([e('a')]))
    expect(r.adopted).toBe(false)
    expect(vault.applied).toEqual([])
  })

  it('primary 失败（非 Error 抛出物）→ String(err) 归一为 primaryError', async () => {
    const store = fakeSyncStore()
    store.list = async () => {
      throw 'primary 字符串异常'
    }
    const states = stateBox()
    const source = src('primary', 'webdav', 'primary')
    const r = await syncVersionedPrimaryAndReplicas({
      primary: { key: 'primary', source, cred: FAKE_CRED, backend: fakeBackend() },
      replicas: [],
      store,
      vaultJson: v([e('a')]),
      password: PASSWORD,
      profile: PROFILE,
      deviceId: DEV_A,
      lease: new MemorySyncLease(),
      newId: idGen('a'),
      loadVersionedState: states.load,
      saveVersionedState: states.save,
      applyVaultJson: async () => {},
    })
    expect(r.primaryResult).toBeNull()
    expect(r.primaryError).toBe('primary 字符串异常')
    expect(r.primaryErrorStatus).toBeUndefined()
    expect(r.finalVaultJson).toBe(v([e('a')]))
  })

  it.each<[string, () => Error, number | undefined, string]>([
    ['普通 Error', () => new Error('primary 坏'), undefined, 'primary 坏'],
    ['CloudHttpError 401', () => new CloudHttpError('WebDAV', 401), 401, '（HTTP 401）'],
  ])(
    'primary 失败且 replica 合并推进 final 时落盘失败（%s）→ 异常保留 primary 原始错误与结构化 status',
    async (_name, makePrimaryErr, status, msgPart) => {
      const primaryErr = makePrimaryErr()
      const history = fakeSyncStore()
      history.list = async () => {
        throw primaryErr
      }
      const ac = v([e('a'), e('c')])
      const rb = fakeBackend({ path: 'p', bytes: await sealedRemote(5, ac, 'wrong') })
      const source = src('primary', 'webdav', 'primary')
      const repSource = src('rep1', 'webdav', 'replica')
      const vault = localBox(v([e('a'), e('b')]))
      let applyCalls = 0
      const apply = async (json: string): Promise<void> => {
        applyCalls++
        if (applyCalls === 1) throw new Error('落盘坏')
        await vault.apply(json)
      }
      const rejection = await syncVersionedPrimaryAndReplicas({
        primary: { key: 'primary', source, cred: FAKE_CRED, backend: fakeBackend() },
        replicas: [{ key: 'rep1', backend: rb, path: 'p', source: repSource, state: revState(2, v([e('a')])) }],
        store: history,
        vaultJson: vault.get(),
        password: PASSWORD,
        profile: PROFILE,
        deviceId: DEV_A,
        lease: new MemorySyncLease(),
        newId: idGen('a'),
        loadVersionedState: stateBox().load,
        saveVersionedState: stateBox().save,
        applyVaultJson: apply,
      }).then(
        () => { throw new Error('应拒绝') },
        (err: unknown) => err as Error & {
          status?: number; primaryError?: string; primaryErrorStatus?: number; cause?: unknown
        },
      )
      expect(rejection.message).toContain(`${msgPart}；副本收敛失败：落盘坏`)
      expect(rejection.primaryError).toContain(msgPart)
      expect(rejection.cause).toBeInstanceOf(Error)
      expect((rejection.cause as Error).message).toBe('落盘坏')
      expect(rejection.status).toBe(status)
      expect(rejection.primaryErrorStatus).toBe(status)
    },
  )

  it('primary 失败且 replica 合并推进 final：applyVaultJson 落盘合并结果', async () => {
    const store = fakeSyncStore()
    store.list = async () => {
      throw new CloudHttpError('WebDAV', 401)
    }
    const ac = v([e('a'), e('c')])
    const rb = fakeBackend({ path: 'p', bytes: await sealedRemote(5, ac, 'wrong') })
    const source = src('primary', 'webdav', 'primary')
    const repSource = src('rep1', 'webdav', 'replica')
    const vault = localBox(v([e('a'), e('b')]))
    const states = stateBox()
    const r = await syncVersionedPrimaryAndReplicas({
      primary: { key: 'primary', source, cred: FAKE_CRED, backend: fakeBackend() },
      replicas: [{ key: 'rep1', backend: rb, path: 'p', source: repSource, state: revState(2, v([e('a')])) }],
      store,
      vaultJson: vault.get(),
      password: PASSWORD,
      profile: PROFILE,
      deviceId: DEV_A,
      lease: new MemorySyncLease(),
      newId: idGen('a'),
      loadVersionedState: states.load,
      saveVersionedState: states.save,
      applyVaultJson: vault.apply,
    })
    expect(r.primaryResult).toBeNull()
    expect(r.primaryErrorStatus).toBe(401)
    expect(uuidsOf(r.finalVaultJson)).toEqual(['a', 'b', 'c'])
    expect(vault.applied).toEqual([r.finalVaultJson])
    expect(vault.get()).toBe(r.finalVaultJson)
    expect(r.adopted).toBe(true)
  })

  it('primary 拒绝非 eligible 配置（不产生任何云端请求）', async () => {
    const mock = await startMock()
    const primaryEnv = makePrimaryEnv(mock)
    primaryEnv.source = src('primary', 'webdav', 'replica')
    const r = orchestrate({ primaryEnv, replicas: [], vault: localBox(v([e('a')])), states: stateBox() })
    await expect(r).rejects.toThrow('不满足版本化同步条件')
    expect(mock.log).toEqual([])
  })

  it('拒绝未知 mode（不落盘、不跑 replica）', async () => {
    const store = fakeSyncStore()
    const states = stateBox()
    const vault = localBox(v([e('a')]))
    const repBackend = fakeBackend()
    await expect(
      syncVersionedPrimaryAndReplicas({
        primary: { key: 'primary', source: src('primary', 'webdav', 'primary'), cred: FAKE_CRED, backend: fakeBackend() },
        replicas: [{
          key: 'rep1', backend: repBackend, path: 'p', source: src('rep1', 'webdav', 'replica'), state: emptySourceState(),
        }],
        store,
        vaultJson: vault.get(),
        password: PASSWORD,
        profile: PROFILE,
        deviceId: DEV_A,
        lease: new MemorySyncLease(),
        mode: 'preview' as unknown as 'apply' | 'pull',
        loadVersionedState: states.load,
        saveVersionedState: states.save,
        applyVaultJson: vault.apply,
      }),
    ).rejects.toThrow('不支持的版本化同步模式：preview')
    expect(store.puts).toEqual([])
    expect(repBackend.puts).toEqual([])
    expect(vault.applied).toEqual([])
  })

  it('L-05：v2 → 旧路径回退（写旧单对象）→ 再启用 v2 续用 localHead，不重复导入且 v2 命名空间不变', { timeout: 30_000 }, async () => {
    const mock = await startMock()
    const primaryEnv = makePrimaryEnv(mock)
    const vaultJson = v([e('a')])
    const states = stateBox()
    const vault = localBox(vaultJson)
    // 旧 SourceSyncState 共存快照：v2 全程不得改写旧基线键
    const legacyStateAdapter = createMemoryStorage()
    await saveSyncState(legacyStateAdapter, 'primary', { lastKnownRemoteRev: 7, baseSnapshot: vaultJson })
    const legacyStateSnapshot = await legacyStateAdapter.get(SYNC_STATE_KEY)
    expect(legacyStateSnapshot).not.toBeNull()
    const idA = idGen('a')
    const r1 = await orchestrate({ primaryEnv, replicas: [], vault, states, newId: idA })
    if (r1.primaryResult === null || r1.primaryResult.action === 'busy') throw new Error('首轮应成功')
    const head1 = r1.primaryResult.state.localHead
    expect(head1).not.toBeNull()
    const v2Snapshot = new Map(mock.listKeys(primaryEnv.root).map((k) => [k, mock.readObject(k)!]))

    // 回退旧路径：syncMultipleTargets 写 primary 旧单对象（不触碰 v2 命名空间）
    const oldState = emptySourceState()
    const legacyRun = await syncMultipleTargets({
      targets: [{ key: 'primary', backend: primaryEnv.backend, path: primaryEnv.path, source: primaryEnv.source, state: oldState }],
      vaultJson,
      password: PASSWORD,
      profile: PROFILE,
      deviceId: DEV_A,
    })
    expect(legacyRun.results[0]!.outcome).toMatchObject({ action: 'uploaded', newRev: 1 })
    expect(mock.readObject(primaryEnv.path)).not.toBeNull()
    for (const [k, bytes] of v2Snapshot) {
      expect(Buffer.from(mock.readObject(k)!).equals(Buffer.from(bytes))).toBe(true)
    }
    expect(mock.listKeys(primaryEnv.root).sort()).toEqual([...v2Snapshot.keys()].sort())

    // 再启用 v2：读取旧单对象哈希与当前头内容等价 → 仅记录 legacyImportedHash，不造新修订，localHead 续用
    const mark = mock.mark()
    const legacy = makeLegacyReader(primaryEnv)
    const r2 = await orchestrate({ primaryEnv, replicas: [], vault, states, legacy: legacy.reader, newId: idA })
    if (r2.primaryResult === null || r2.primaryResult.action === 'busy') throw new Error('二轮应成功')
    expect(r2.primaryResult.action).toBe('in-sync')
    expect(r2.primaryResult.state.localHead).toBe(head1)
    expect(r2.primaryResult.state.legacyImportedHash).toBe(await contentHashVault(vaultJson))
    expect(r2.finalVaultJson).toBe(vaultJson)
    expect(r2.adopted).toBe(false)
    expect(legacy.calls()).toBe(1)
    expectZeroWrite(mock, mark)
    expect(mock.listKeys(primaryEnv.root).sort()).toEqual([...v2Snapshot.keys()].sort())
    // 旧 SourceSyncState 对象全程未被改写（回退旧路径仍可读旧状态）
    expect(await legacyStateAdapter.get(SYNC_STATE_KEY)).toBe(legacyStateSnapshot)
    expect(await loadSyncState(legacyStateAdapter, 'primary')).toEqual({
      lastKnownRemoteRev: 7, baseSnapshot: vaultJson,
    })
  })

  it('L-07：primary + 2 replica 其一 500 失败不影响 primary/其余 replica，下轮解除故障重试成功', { timeout: 30_000 }, async () => {
    const mock = await startMock()
    const primaryEnv = makePrimaryEnv(mock)
    const rep1 = makeReplicaEnv(mock, 1)
    const rep2 = makeReplicaEnv(mock, 2)
    const localVault = v([e('a')])
    const states = stateBox()
    const vault = localBox(localVault)
    const fault = mock.control.inject({
      match: { method: 'GET', path: rep2.path, client: 'replica2', occurrence: 'every' },
      action: { type: 'status', status: 500 },
    })

    const idA = idGen('a')
    const r1 = await orchestrate({
      primaryEnv,
      replicas: [replicaTarget(rep1), replicaTarget(rep2)],
      vault,
      states,
      newId: idA,
    })
    if (r1.primaryResult === null || r1.primaryResult.action === 'busy') throw new Error('primary 应成功')
    expect(r1.primaryResult.action).toBe('uploaded')
    const head1 = r1.primaryResult.state.localHead
    expect(head1).not.toBeNull()
    expect(r1.replica!.results.find((x) => x.key === 'rep1')!.outcome).toMatchObject({ action: 'uploaded', newRev: 1 })
    const rep2Result = r1.replica!.results.find((x) => x.key === 'rep2') as TargetResult
    expect(rep2Result.outcome).toBeNull()
    expect(rep2Result.error).toContain('HTTP 500')
    expect(rep2Result.errorStatus).toBe(500)
    expect(r1.replica!.states['rep2']).toEqual(emptySourceState())
    expect(mock.readObject(rep2.path)).toBeNull()
    await expectOpensTo(mock.readObject(rep1.path)!, localVault)
    expect(r1.finalVaultJson).toBe(localVault)
    const primaryKeysAfterRound1 = mock.listKeys(primaryEnv.root).sort()

    fault.dispose()
    const mark = mock.mark()
    const rep1State = r1.replica!.states['rep1']!
    const r2 = await orchestrate({
      primaryEnv,
      replicas: [replicaTarget(rep1, rep1State), replicaTarget(rep2)],
      vault,
      states,
      newId: idA,
    })
    if (r2.primaryResult === null || r2.primaryResult.action === 'busy') throw new Error('二轮 primary 应成功')
    expect(r2.primaryResult.action).toBe('in-sync')
    expect(r2.primaryResult.state.localHead).toBe(head1)
    expect(r2.replica!.results.find((x) => x.key === 'rep1')!.outcome).toMatchObject({ action: 'in-sync' })
    expect(r2.replica!.results.find((x) => x.key === 'rep2')!.outcome).toMatchObject({ action: 'uploaded', newRev: 1 })
    await expectOpensTo(mock.readObject(rep2.path)!, localVault)
    expect(r2.replica!.states['rep2']).toEqual({ lastKnownRemoteRev: 1, baseSnapshot: localVault })
    expect(mock.listKeys(primaryEnv.root).sort()).toEqual(primaryKeysAfterRound1)
    // 二轮对 rep2 只有 PUT/GET（无 primary 命名空间写入）
    const writes = mock.since(mark).filter((x) => x.method === 'PUT' || x.method === 'DELETE')
    expect(writes.every((x) => x.path === rep2.path)).toBe(true)
  })

  it('pull 模式：primary 只读云（本地 pending）且 replica 走 preview，整轮零云写入', { timeout: 30_000 }, async () => {
    const mock = await startMock()
    const primaryEnv = makePrimaryEnv(mock)
    const rep1 = makeReplicaEnv(mock, 1)
    const baseVault = v([e('a')], 10)
    const states = stateBox()
    const vault = localBox(baseVault)
    const idA = idGen('a')
    // 基线：A 推送基线条目 a，replica 收敛到同一内容
    const r0 = await orchestrate({
      primaryEnv,
      replicas: [replicaTarget(rep1)],
      vault,
      states,
      newId: idA,
    })
    if (r0.primaryResult === null || r0.primaryResult.action === 'busy') throw new Error('基线轮应成功')
    const repState0 = r0.replica!.states['rep1']!
    const baseStateForB = structuredClone(states.states.get('primary')!) as VersionedSyncState

    // 对端设备 B 新增条目 remote
    await runVersionedSync({
      sourceId: 'primary',
      store: primaryEnv.store,
      lease: new MemorySyncLease(),
      password: PASSWORD,
      profile: PROFILE,
      deviceId: DEV_B,
      now: () => 2000,
      newId: idGen('b'),
      loadState: async () => baseStateForB,
      saveState: async () => {},
      loadVaultJson: async () => v([e('a'), e('remote')], 20),
      applyVaultJson: async () => {},
    })
    // 本地 A 同时新增条目 local（不经过 apply 回调，模拟用户本地编辑）
    vault.setCurrent(v([e('a'), e('local')], 30))

    const mark = mock.mark()
    const r = await orchestrate({
      primaryEnv,
      replicas: [replicaTarget(rep1, repState0)],
      vault,
      states,
      mode: 'pull',
      newId: idA,
      now: () => 3000,
    })
    if (r.primaryResult === null || r.primaryResult.action === 'busy') throw new Error('pull 轮应成功')
    expect(r.primaryResult.action).toBe('merged')
    expect(r.primaryResult.applied).toBe(true)
    expect(r.primaryResult.state.pendingPublish).toBe(true)
    expect(uuidsOf(r.finalVaultJson)).toEqual(['a', 'local', 'remote'])
    expect(vault.applied).toEqual([r.finalVaultJson])
    expect(vault.get()).toBe(r.finalVaultJson)
    expect(r.adopted).toBe(true)
    // replica 走 preview：outcome 为 uploaded 预览但零写、零状态推导
    const repOut = r.replica!.results.find((x) => x.key === 'rep1')!
    expect(repOut.outcome).toMatchObject({ action: 'uploaded', remoteRev: 1 })
    expect(repOut.outcome!.newRev).toBeUndefined()
    expect(r.replica!.states['rep1']).toEqual(repState0)
    expectZeroWrite(mock, mark)
    // replica 旧对象仍是基线内容（pull 模式零写）
    await expectOpensTo(mock.readObject(rep1.path)!, baseVault)
    // primary 云命名空间未新增修订/ref（pull 零写）
    expect(mock.since(mark).every((x) => x.method === 'GET' || x.method === 'PROPFIND')).toBe(true)
  })

  it('pull 模式 replica 云端较新（downloaded 漂移保护）：远端并入 final 并落本地，整轮零云写', { timeout: 30_000 }, async () => {
    const mock = await startMock()
    const primaryEnv = makePrimaryEnv(mock)
    const rep1 = makeReplicaEnv(mock, 1)
    const baseVault = v([e('a')], 10)
    const states = stateBox()
    const vault = localBox(baseVault)
    const idA = idGen('a')
    const r0 = await orchestrate({
      primaryEnv,
      replicas: [replicaTarget(rep1)],
      vault,
      states,
      newId: idA,
    })
    if (r0.primaryResult === null || r0.primaryResult.action === 'busy') throw new Error('基线轮应成功')
    const repState0 = r0.replica!.states['rep1']!
    // replica 云端被误配置写入较新内容 AD（rev5）；primary 与本端均未动
    const ad = v([e('a'), e('d')], 20)
    const drifted = await sealedRemote(5, ad, await contentHashVault(baseVault))
    mock.seedObject(rep1.path, drifted)
    const mark = mock.mark()
    const r = await orchestrate({
      primaryEnv,
      replicas: [replicaTarget(rep1, repState0)],
      vault,
      states,
      mode: 'pull',
      newId: idA,
      now: () => 3000,
    })
    if (r.primaryResult === null || r.primaryResult.action === 'busy') throw new Error('pull 轮应成功')
    expect(r.primaryResult.action).toBe('in-sync')
    // downloaded → 两方并入 final（不丢 replica 远端 d）并经 applyVaultJson 落本地
    expect(uuidsOf(r.finalVaultJson)).toEqual(['a', 'd'])
    expect(vault.applied).toEqual([r.finalVaultJson])
    expect(vault.get()).toBe(r.finalVaultJson)
    expect(r.adopted).toBe(true)
    // 并入后二次 preview 调用以远端现值刷新基线 → in-sync 预览；preview states 原样
    expect(r.replica!.results.find((x) => x.key === 'rep1')!.outcome).toMatchObject({
      action: 'in-sync', remoteRev: 5,
    })
    expect(r.replica!.states['rep1']).toEqual(repState0)
    expectZeroWrite(mock, mark)
    expect(Buffer.from(mock.readObject(rep1.path)!).equals(Buffer.from(drifted))).toBe(true)
  })

  it('replicas 非空但全为 disabled/非 replica → replica 返回 null，不产生空结果壳', async () => {
    const store = fakeSyncStore()
    const states = stateBox()
    const vault = localBox(v([e('a')]))
    const disabledBackend = fakeBackend()
    const primaryRoleBackend = fakeBackend()
    const r = await syncVersionedPrimaryAndReplicas({
      primary: { key: 'primary', source: src('primary', 'webdav', 'primary'), cred: FAKE_CRED, backend: fakeBackend() },
      replicas: [
        {
          key: 'off', backend: disabledBackend, path: 'off', state: emptySourceState(),
          source: src('off', 'webdav', 'replica', { enabled: false }),
        },
        {
          key: 'not-replica', backend: primaryRoleBackend, path: 'pri', state: emptySourceState(),
          source: src('not-replica', 'webdav', 'primary'),
        },
      ],
      store,
      vaultJson: vault.get(),
      password: PASSWORD,
      profile: PROFILE,
      deviceId: DEV_A,
      lease: new MemorySyncLease(),
      newId: idGen('a'),
      loadVersionedState: states.load,
      saveVersionedState: states.save,
      applyVaultJson: vault.apply,
    })
    expect(r.primaryResult).toMatchObject({ action: 'uploaded' })
    expect(r.replica).toBeNull()
    expect(r.finalVaultJson).toBe(v([e('a')]))
    expect(r.adopted).toBe(false)
    expect(disabledBackend.puts).toEqual([])
    expect(primaryRoleBackend.puts).toEqual([])
    expect(vault.applied).toEqual([])
  })
})

describe('回调传播与 syncReplicaTargets 复用（L-06）', () => {
  it('状态/落盘/冲突副本回调传播：replica merged 推进 final 后补一次 applyVaultJson；legacy 仅 primary 调用', async () => {
    const store = fakeSyncStore()
    const localVault = v([e('a'), e('b')])
    const ac = v([e('a'), e('c')])
    const rb = fakeBackend({ path: 'p', bytes: await sealedRemote(5, ac, 'wrong') })
    const vault = localBox(localVault)
    const states = stateBox()
    const copies: Array<{ key: string; bytes: Uint8Array }> = []
    let legacyCalls = 0
    const legacy: VersionedLegacyReader = {
      async load() {
        legacyCalls++
        return null
      },
    }
    const primaryBackend = fakeBackend()
    const r = await syncVersionedPrimaryAndReplicas({
      primary: { key: 'primary', source: src('primary', 'webdav', 'primary'), cred: FAKE_CRED, backend: primaryBackend },
      replicas: [{
        key: 'rep1',
        backend: rb,
        path: 'p',
        source: src('rep1', 'webdav', 'replica'),
        state: revState(2, v([e('a')])),
      }],
      store,
      vaultJson: localVault,
      password: PASSWORD,
      profile: PROFILE,
      deviceId: DEV_A,
      lease: new MemorySyncLease(),
      newId: idGen('a'),
      loadVersionedState: states.load,
      saveVersionedState: states.save,
      applyVaultJson: vault.apply,
      legacy,
      onConflictBackup: (key, bytes) => { copies.push({ key, bytes }) },
    })
    expect(r.primaryResult).toMatchObject({ action: 'uploaded' })
    expect(r.replica!.results.find((x) => x.key === 'rep1')!.outcome).toMatchObject({
      action: 'merged', remoteRev: 5, newRev: 6,
    })
    expect(uuidsOf(r.finalVaultJson)).toEqual(['a', 'b', 'c'])
    // primary 未 applied（本地内容==上传内容）→ 仅 replica 并入推进 final 时 applyVaultJson 一次
    expect(vault.applied).toEqual([r.finalVaultJson])
    expect(vault.get()).toBe(r.finalVaultJson)
    expect(r.adopted).toBe(true)
    expect(copies).toHaveLength(1)
    expect(copies[0]!.key).toBe('rep1')
    await expectOpensTo(copies[0]!.bytes, localVault)
    expect(legacyCalls).toBe(1)
    // cred/backend 仅供宿主携带（legacy reader 自建），编排内部不直接触碰 backend 路径
    expect(primaryBackend.puts).toEqual([])
    expect(primaryBackend.gets).toEqual([])
    expect([...new Set(states.loadedIds)]).toEqual(['primary'])
    expect([...new Set(states.savedIds)]).toEqual(['primary'])
    expect(r.replica!.states['rep1']).toEqual({ lastKnownRemoteRev: 6, baseSnapshot: r.finalVaultJson })
  })

  it('syncReplicaTargets 复用：过滤非 enabled replica，保留 keep readPath 读写分离且不触碰 refs/revisions', async () => {
    const stale = v([e('x')])
    const readPath = 'dir/vault-20260101-000000.totpbackup'
    const targetPath = 'dir/vault-20260101-000001.totpbackup'
    const staleBytes = await sealedRemote(5, stale)
    const keepBackend = fakeBackend({ path: readPath, bytes: staleBytes })
    const disabledBackend = fakeBackend()
    const primaryBackend = fakeBackend()
    const finalVault = v([e('a'), e('b')])
    const replicas: MultiTargetInput[] = [
      {
        key: 'rep-keep', backend: keepBackend, path: targetPath, readPath,
        source: src('rep-keep', 'webdav', 'replica', { retention: { type: 'keep', n: 3 } }),
        state: revState(5, stale),
      },
      {
        key: 'rep-off', backend: disabledBackend, path: 'off',
        source: src('rep-off', 'webdav', 'replica', { enabled: false }), state: emptySourceState(),
      },
      {
        key: 'not-replica', backend: primaryBackend, path: 'pri',
        source: src('not-replica', 'webdav', 'primary'), state: emptySourceState(),
      },
    ]
    const r = await syncReplicaTargets({
      replicas,
      vaultJson: finalVault,
      password: PASSWORD,
      profile: PROFILE,
      deviceId: DEV_A,
    })
    expect(r.results.map((x) => x.key)).toEqual(['rep-keep'])
    expect(Object.keys(r.states)).toEqual(['rep-keep'])
    expect(r.results[0]!.outcome).toMatchObject({ action: 'uploaded', remoteRev: 5, newRev: 6 })
    expect(r.finalVaultJson).toBe(finalVault)
    expect(r.adopted).toBe(false)
    expect(r.conflicts).toEqual([])
    expect(keepBackend.puts).toEqual([targetPath])
    // readPath 对象零改动
    expect(Buffer.from(keepBackend.map.get(readPath)!).equals(Buffer.from(staleBytes))).toBe(true)
    await expectOpensTo(keepBackend.map.get(targetPath)!, finalVault)
    const header = JSON.parse(new TextDecoder().decode(keepBackend.map.get(targetPath)!)) as {
      sync: { rev: number; baseRev: number; baseContentHash: string; deviceId: string }
    }
    expect(header.sync).toMatchObject({
      rev: 6,
      baseRev: 5,
      deviceId: DEV_A,
      baseContentHash: await contentHashVault(stale),
    })
    expect(r.states['rep-keep']).toEqual({ lastKnownRemoteRev: 6, baseSnapshot: finalVault })
    expect(disabledBackend.puts).toEqual([])
    expect(primaryBackend.puts).toEqual([])
    const allKeys = [...keepBackend.map.keys()]
    expect(allKeys.some((k) => /(?:^|\/)(?:refs|revisions)\//.test(k))).toBe(false)
  })
})

describe('primaryMultiTarget 启动重放（Critical B）', () => {
  it('pull 待应用重放后 applied=true，finalVaultJson 与 replica 内容取实际 headDoc vault 且与本地一致', { timeout: 30_000 }, async () => {
    const mock = await startMock()
    const primaryEnv = makePrimaryEnv(mock)
    const rep1 = makeReplicaEnv(mock, 1)
    const baseVault = v([e('a')], 10)
    const states = stateBox()
    const vault = localBox(baseVault)
    const idA = idGen('a')
    const r0 = await orchestrate({
      primaryEnv,
      replicas: [replicaTarget(rep1)],
      vault,
      states,
      newId: idA,
    })
    if (r0.primaryResult === null || r0.primaryResult.action === 'busy') throw new Error('基线轮应成功')
    const repState0 = r0.replica!.states['rep1']!
    const baseStateForB = structuredClone(states.states.get('primary')!) as VersionedSyncState

    // 设备 B 推进新远端修订（新增 remote）
    await runVersionedSync({
      sourceId: 'primary',
      store: primaryEnv.store,
      lease: new MemorySyncLease(),
      password: PASSWORD,
      profile: PROFILE,
      deviceId: DEV_B,
      now: () => 2000,
      newId: idGen('b'),
      loadState: async () => baseStateForB,
      saveState: async () => {},
      loadVaultJson: async () => v([e('a'), e('remote')], 20),
      applyVaultJson: async () => {},
    })
    // A 本地新增 local 后 pull，但 applyVaultJson 失败：持久化 pendingApplyDoc，本地 vault 保持旧内容
    vault.setCurrent(v([e('a'), e('local')], 30))
    await expect(runVersionedSync({
      sourceId: 'primary',
      store: primaryEnv.store,
      lease: new MemorySyncLease(),
      password: PASSWORD,
      profile: PROFILE,
      deviceId: DEV_A,
      now: () => 3000,
      newId: idA,
      mode: 'pull',
      loadState: () => states.load('primary'),
      saveState: (s) => states.save('primary', s),
      loadVaultJson: async () => vault.get(),
      applyVaultJson: async () => { throw new Error('locked apply') },
    })).rejects.toThrow('locked apply')
    const interrupted = states.states.get('primary')!
    expect(interrupted.pendingApplyDoc).not.toBeNull()
    expect(uuidsOf(JSON.stringify(interrupted.pendingApplyDoc!.vault))).toEqual(['a', 'local', 'remote'])
    expect(uuidsOf(vault.get())).toEqual(['a', 'local'])

    // 经编排重试 apply：启动按基线重放应用（applied=true）→ 晋升并发布 pending → replica 收敛到实际内容
    const r = await orchestrate({
      primaryEnv,
      replicas: [replicaTarget(rep1, repState0)],
      vault,
      states,
      newId: idA,
      now: () => 4000,
    })
    if (r.primaryResult === null || r.primaryResult.action === 'busy') throw new Error('重放轮应成功')
    expect(r.primaryResult.applied).toBe(true)
    expect(r.primaryResult.action).toBe('uploaded')
    expect(uuidsOf(JSON.stringify(r.primaryResult.state.headDoc!.vault))).toEqual(['a', 'local', 'remote'])
    expect(uuidsOf(r.finalVaultJson)).toEqual(['a', 'local', 'remote'])
    expect(vault.get()).toBe(r.finalVaultJson)
    expect(r.adopted).toBe(true)
    const repOut = r.replica!.results.find((x) => x.key === 'rep1')!
    expect(repOut.outcome).not.toBeNull()
    await expectOpensTo(mock.readObject(rep1.path)!, r.finalVaultJson)
    expect(r.replica!.states['rep1']!.baseSnapshot).toBe(r.finalVaultJson)
    expect(states.states.get('primary')!.pendingApplyDoc).toBeNull()
    expect(states.states.get('primary')!.pendingPublish).toBe(false)
  })
})
