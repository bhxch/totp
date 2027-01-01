/**
 * 云同步 runner 版本化 primary 路由（Task 14；R-01/R-02/R-04/R-05/L-07 的 runner 层覆盖）：
 * - eligible（enabled+primary+overwrite+非 local+白名单 provider+租约+deps 齐备）→ core
 *   syncVersionedPrimaryAndReplicas（v2 引擎 + 旧 replica 收敛），既有多目标旧路径不触达；
 * - ineligible（keep / replica 角色 / 非白名单 / 无租约 / 租约工厂抛错 / deps 缺失）→ 既有
 *   syncMultipleTargets/pullAll 旧路径原样；
 * - v2 无 manual 预览确认门；pull 模式零云写；busy 记跳过态零写零状态；auto 内容门命中不阻断 v2 拉取；
 *   本地落盘仅经编排 applyVaultJson（不二次 persist）；旧单对象只读导入（v2/v3 信封）；
 *   旧 SourceSyncState 仅首次迁移只读 baseSnapshot（不写回）；401/403 凭据失效映射；replica 失败隔离；v2 冲突回调与 onConflicts 汇总。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  CloudHttpError, MemorySyncLease, contentHashVault, createBackupEnvelope, createSyncEnvelope,
  emptyVersionedSyncState, encodeRevisionDoc, serializeRef, snapshotFromVault,
  type BackupSource, type CloudBackend, type CloudCred, type ConflictRecord, type EntryConflict,
  type RevisionDoc, type SourceSyncState, type SyncLease, type SyncStore, type VersionedSyncState,
} from '@totp/core'
import { createCloudSyncRunner, type CloudRunnerDeps } from '../src/components/cloudRunner'
import { createTestI18n } from './helpers/i18n'

const PW = 'pw'
const PATH = 'totp-backup.totpbackup'
const testT = createTestI18n().global.t
const t = (key: string, params: Record<string, unknown> = {}): string => testT(key, params)

/** 完整合法条目（v2 引擎 legacy 导入走 validateVaultObject 严格校验） */
function entry(uuid: string, over: Record<string, unknown> = {}) {
  return {
    uuid, type: 'totp', issuer: 'I', label: uuid, secret: 'JBSWY3DPEHPK3PXP',
    algorithm: 'SHA1', digits: 6, period: 30, tagIds: [], order: 0, createdAt: 1, updatedAt: 1, ...over,
  }
}
function vault(entries: unknown[], extra: Record<string, unknown> = {}) {
  return JSON.stringify({ version: 2, entries, tags: [], updatedAt: 1, ...extra })
}
const VA = vault([entry('a', { label: 'A', updatedAt: 1 })])
const bytesOf = (s: string) => new TextEncoder().encode(s)

const WEBDAV_CRED: CloudCred = { backend: 'webdav', serverUrl: 'https://dav', username: 'u', password: 'p' }
const source = (id: string, over: Partial<BackupSource> = {}): BackupSource => ({
  id, kind: 'webdav', name: id, retention: { type: 'overwrite' }, enabled: true, role: 'primary', ...over,
})

/** 内存 fake 旧单对象后端（legacy reader / replica 旧路径消费） */
function fakeBackend(initial?: Uint8Array, initialPath = PATH) {
  const store = new Map<string, Uint8Array>()
  if (initial) store.set(initialPath, initial)
  const b: CloudBackend & {
    store: Map<string, Uint8Array>
    putCount: number
    getCount: number
    listBackups?: () => Promise<string[]>
  } = {
    id: 'webdav' as const,
    store,
    putCount: 0,
    getCount: 0,
    async put(path: string, data: Uint8Array) {
      b.putCount++
      store.set(path, data)
    },
    async get(path: string) {
      b.getCount++
      return store.get(path) ?? null
    },
    async delete(path: string) {
      store.delete(path)
    },
    async exists(path: string) {
      return store.has(path)
    },
  }
  return b
}

/** 内存 fake SyncStore（v2 命名空间 refs/revisions；计数供零写断言） */
interface FakeSyncStore extends SyncStore {
  map: Map<string, Uint8Array>
  puts: number
  deletes: number
  gets: number
  snapshot(): { puts: number; deletes: number; size: number }
}
function fakeSyncStore(): FakeSyncStore {
  const map = new Map<string, Uint8Array>()
  const s: FakeSyncStore = {
    map,
    puts: 0,
    deletes: 0,
    gets: 0,
    snapshot: () => ({ puts: s.puts, deletes: s.deletes, size: map.size }),
    async list(prefix) {
      return [...map.keys()].filter((k) => k.startsWith(prefix)).sort()
    },
    async get(key) {
      s.gets++
      const bytes = map.get(key)
      // jsdom 环境 core 的 TextEncoder 返回 Node realm Uint8Array，parseRef 的 `instanceof Uint8Array`
      // 需要本 realm 视图；真实浏览器同 realm 无此差异（new Uint8Array(view) 仅复制字节）
      return bytes === undefined ? null : new Uint8Array(bytes)
    },
    async put(key, data) {
      s.puts++
      map.set(key, new Uint8Array(data))
    },
    async delete(key) {
      s.deletes++
      map.delete(key)
    },
  }
  return s
}

/** 每实例独立的 v2 状态持久化替身（跨实例共享同一 SyncStore 模拟两台设备） */
function versionedStateBag() {
  const m = new Map<string, VersionedSyncState>()
  return {
    map: m,
    load: vi.fn(async (id: string): Promise<VersionedSyncState> => m.get(id) ?? emptyVersionedSyncState()),
    save: vi.fn(async (id: string, st: VersionedSyncState): Promise<void> => {
      m.set(id, st)
    }),
  }
}

interface VersionedDepsOverrides extends Partial<CloudRunnerDeps> {
  store?: SyncStore
  lease?: SyncLease | null
  states?: ReturnType<typeof versionedStateBag>
}

/** 版本化 deps 基线（默认 eligible：webdav primary + 非空内存租约 + 内存 SyncStore + 状态 bag） */
function makeVersionedDeps(over: VersionedDepsOverrides = {}) {
  const { store = fakeSyncStore(), lease = new MemorySyncLease(), states = versionedStateBag(), ...rest } = over
  const contentHash = new Map<string, string>()
  const loadSources = vi.fn(async (): Promise<Array<{ source: BackupSource; cred: CloudCred }>> => [
    { source: source('s1'), cred: WEBDAV_CRED },
  ])
  const loadSyncState = vi.fn(async (_id: string): Promise<SourceSyncState> => ({ lastKnownRemoteRev: null, baseSnapshot: null }))
  const saveSyncState = vi.fn(async (_id: string, _st: SourceSyncState): Promise<void> => {})
  const persistAdopted = vi.fn(async (_json: string): Promise<void> => {})
  const saveConflictBackup = vi.fn()
  const recordStatus = vi.fn()
  const onProgress = vi.fn()
  const onConflicts = vi.fn()
  const onError = vi.fn()
  const onAuthFailure = vi.fn()
  const onVersionedConflicts = vi.fn()
  const loadContentHash = vi.fn(async (): Promise<string | null> => contentHash.get('h') ?? null)
  const saveContentHash = vi.fn(async (h: string | null): Promise<void> => {
    if (h === null) contentHash.delete('h')
    else contentHash.set('h', h)
  })
  const makeBackend = vi.fn((_cred: CloudCred) => fakeBackend())
  const makeSyncStore = vi.fn((cred: CloudCred) => {
    void cred
    return store
  })
  const makeSyncLease = vi.fn((_sourceId: string): SyncLease | null => lease)
  const deps: CloudRunnerDeps = {
    isLocked: () => false,
    getSecret: () => PW,
    getVaultJson: () => VA,
    loadSources,
    loadSyncState,
    saveSyncState,
    deviceId: async () => 'dev-a',
    loadContentHash,
    saveContentHash,
    makeBackend,
    persistAdopted,
    saveConflictBackup,
    kdfProfile: () => 'fast',
    recordStatus,
    t,
    onProgress,
    onConflicts,
    onError,
    onAuthFailure,
    makeSyncStore,
    makeSyncLease,
    loadVersionedState: states.load,
    saveVersionedState: states.save,
    onVersionedConflicts,
    ...rest,
  }
  return {
    deps,
    store: store as FakeSyncStore,
    states, contentHash,
    loadSources, loadSyncState, saveSyncState, persistAdopted, saveConflictBackup, recordStatus,
    onProgress, onConflicts, onError, onAuthFailure, onVersionedConflicts, loadContentHash,
    saveContentHash, makeBackend, makeSyncStore, makeSyncLease,
  }
}

  it('provider 历史窗口：Gist primary 收窄为 24（清理窗口外旧修订，文件数远低于 300），WebDAV primary 保持 64', { timeout: 30_000 }, async () => {
    const emptyVaultJson = vault([])
    const seedChain = async (store: FakeSyncStore): Promise<void> => {
      const snap = snapshotFromVault(
        { version: 2, entries: [], tags: [], updatedAt: 0 },
        { logicalTime: 1, deviceId: 'dev-seed' },
      )
      let prev: string | null = null
      for (let i = 1; i <= 30; i++) {
        const id = `r${String(i).padStart(2, '0')}`
        const doc: RevisionDoc = {
          format: 1,
          id,
          parents: prev === null ? [] : [prev],
          deviceId: 'dev-seed',
          generation: i,
          logicalTime: i,
          createdAt: 1000 + i,
          ...snap,
        }
        store.map.set(`revisions/${id}.rev`, await encodeRevisionDoc(doc, PW, 'fast'))
        prev = id
      }
      store.map.set('refs/dev-other.json', serializeRef(prev!, 1))
    }
    // Gist primary：host 传入 window 24 → head gen30（r30）清理窗口外 r01..r05，保留 r06..r30（25 个修订 + 2 refs << 300）
    const gistStore = fakeSyncStore()
    await seedChain(gistStore)
    const gistCred: CloudCred = { backend: 'gist', token: 'tok', gistId: 'gid' }
    const hGist = makeVersionedDeps({
      store: gistStore,
      getVaultJson: () => emptyVaultJson,
      loadSources: async () => [{ source: source('s1', { kind: 'gist' }), cred: gistCred }],
    })
    await createCloudSyncRunner(hGist.deps).run('auto')
    for (let i = 1; i <= 5; i++) {
      expect(gistStore.map.has(`revisions/r${String(i).padStart(2, '0')}.rev`), `r${i} 应被清理`).toBe(false)
    }
    for (let i = 6; i <= 30; i++) {
      expect(gistStore.map.has(`revisions/r${String(i).padStart(2, '0')}.rev`), `r${i} 应保留`).toBe(true)
    }
    const gistRevCount = [...gistStore.map.keys()].filter((k) => k.startsWith('revisions/')).length
    expect(gistRevCount).toBe(25)
    expect(gistRevCount + 2).toBeLessThan(300)
    // WebDAV primary：默认 window 64（head gen30 ≤ 64 小历史快路径）→ 旧修订全部保留
    const webdavStore = fakeSyncStore()
    await seedChain(webdavStore)
    const hWebdav = makeVersionedDeps({ store: webdavStore, getVaultJson: () => emptyVaultJson })
    await createCloudSyncRunner(hWebdav.deps).run('auto')
    for (let i = 1; i <= 30; i++) {
      expect(webdavStore.map.has(`revisions/r${String(i).padStart(2, '0')}.rev`), `r${i} 应保留`).toBe(true)
    }
  })

describe('版本化 primary 路由（Task 14）', () => {
  it('eligible primary 走 v2：写 SyncStore 命名空间、旧单对象零写、旧 SourceSyncState 不读不写（无旧对象）、状态/内容门/进度/摘要接线', async () => {
    const h = makeVersionedDeps()
    await createCloudSyncRunner(h.deps).run()
    // v2 写 refs/revisions 命名空间（首推：修订 + 本端 ref）
    expect(h.store.puts).toBeGreaterThanOrEqual(2)
    expect(h.store.map.has('refs/dev-a.json')).toBe(true)
    expect([...h.store.map.keys()].some((k) => k.startsWith('revisions/'))).toBe(true)
    // legacy reader 只读旧对象（GET 一次），旧后端零写
    const primaryBackend = h.makeBackend.mock.results[0]!.value as ReturnType<typeof fakeBackend>
    expect(primaryBackend.getCount).toBe(1)
    expect(primaryBackend.putCount).toBe(0)
    // 无旧单对象 → 不读取旧 SourceSyncState（旧键保留供回退）
    expect(h.loadSyncState).not.toHaveBeenCalled()
    expect(h.saveSyncState).not.toHaveBeenCalled()
    // v2 状态经宿主回调持久化（本地提交 pendingPublish=false）
    expect(h.states.save).toHaveBeenCalledWith('s1', expect.objectContaining({
      format: 1, localHead: expect.any(String), pendingPublish: false,
    }))
    // 纯上传不改本地内容：编排未调 applyVaultJson，runner 不重复 persist
    expect(h.persistAdopted).not.toHaveBeenCalled()
    // 内容门基线 = final 内容 hash
    expect(h.saveContentHash).toHaveBeenLastCalledWith(await contentHashVault(VA))
    expect(h.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已上传')
    expect(h.onProgress).toHaveBeenCalledWith(1, 1)
    expect(h.onVersionedConflicts).toHaveBeenCalledWith([], 's1')
    expect(h.onConflicts).toHaveBeenCalledWith(0)
  })

  it('v2 in-sync：空库 + 云端无修订 → 零写、记已是最新、内容门基线=空 vault hash', async () => {
    const empty = vault([])
    const h = makeVersionedDeps({ getVaultJson: () => empty })
    await createCloudSyncRunner(h.deps).run()
    expect(h.store.puts).toBe(0)
    expect(h.store.map.size).toBe(0)
    expect(h.persistAdopted).not.toHaveBeenCalled()
    expect(h.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已是最新')
    expect(h.saveContentHash).toHaveBeenLastCalledWith(await contentHashVault(empty))
    expect(h.onVersionedConflicts).toHaveBeenCalledWith([], 's1')
    expect(h.onProgress).toHaveBeenCalledWith(1, 1)
  })

  it('ineligible：makeSyncLease 返回 null → 回退旧路径（旧对象 PUT + 旧状态回写，v2 store/状态零调用）', async () => {
    const legacy = fakeBackend()
    const h = makeVersionedDeps({ makeBackend: () => legacy, makeSyncLease: () => null })
    await createCloudSyncRunner(h.deps).run()
    expect(legacy.putCount).toBe(1)
    expect(legacy.store.has(PATH)).toBe(true)
    expect(h.saveSyncState).toHaveBeenCalledWith('s1', expect.any(Object))
    expect(h.loadSyncState).toHaveBeenCalledWith('s1')
    expect(h.makeSyncStore).not.toHaveBeenCalled()
    expect(h.states.save).not.toHaveBeenCalled()
    expect(h.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已上传')
  })

  it('ineligible：keep primary → 旧路径（keep 不升级 v2，不调 SyncStore/版本化状态）', async () => {
    const legacy = fakeBackend()
    legacy.listBackups = async () => [...legacy.store.keys()]
    const h = makeVersionedDeps({
      loadSources: async () => [{ source: source('s1', { retention: { type: 'keep', n: 2 } }), cred: WEBDAV_CRED }],
      makeBackend: () => legacy,
      makeSyncLease: () => new MemorySyncLease(),
    })
    await createCloudSyncRunner(h.deps).run()
    expect(legacy.putCount).toBe(1)
    expect([...legacy.store.keys()][0]).toMatch(/^vault-\d{8}-\d{6}\.totpbackup$/)
    expect(h.makeSyncStore).not.toHaveBeenCalled()
  })

  it('ineligible：无 enabled primary（仅 replica 角色）→ 旧路径抛 no primary target（onError/recordStatus false）', async () => {
    const leaseFactory = vi.fn(() => new MemorySyncLease())
    const h = makeVersionedDeps({
      loadSources: async () => [{ source: source('s1', { role: 'replica' }), cred: WEBDAV_CRED }],
      makeSyncLease: leaseFactory,
    })
    await expect(createCloudSyncRunner(h.deps).run()).resolves.toBeUndefined()
    expect(leaseFactory).not.toHaveBeenCalled()
    expect(h.onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'no primary target' }))
    expect(h.recordStatus).toHaveBeenLastCalledWith(false, 'no primary target')
  })

  it('ineligible：非白名单 provider（local kind）→ 旧路径（不调 SyncStore/版本化状态）', async () => {
    const legacy = fakeBackend()
    const h = makeVersionedDeps({
      loadSources: async () => [{ source: source('s1', { kind: 'local' }), cred: WEBDAV_CRED }],
      makeBackend: () => legacy,
    })
    await createCloudSyncRunner(h.deps).run()
    expect(legacy.putCount).toBe(1)
    expect(legacy.store.has(PATH)).toBe(true)
    expect(h.makeSyncStore).not.toHaveBeenCalled()
  })

  it('租约不可用（acquire 返回 null 且 isAvailable=false）→ 本轮回退旧路径（不记 busy）', async () => {
    const legacy = fakeBackend()
    const h = makeVersionedDeps({
      makeBackend: () => legacy,
      lease: { acquire: async () => null, isAvailable: () => false },
    })
    await createCloudSyncRunner(h.deps).run()
    expect(legacy.putCount).toBe(1)
    expect(legacy.store.has(PATH)).toBe(true)
    expect(h.saveSyncState).toHaveBeenCalledWith('s1', expect.any(Object)) // 旧路径旧状态回写
    expect(h.states.save).not.toHaveBeenCalled()
    expect(h.makeSyncStore).not.toHaveBeenCalled() // busy/不可用判定先于 store 构造（零云请求）
    expect(h.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已上传') // 旧路径真实结果，非 busy 跳过态
  })

  it('租约不可用（isAvailable 探测抛错）→ try/catch 视为不可用，本轮回退旧路径', async () => {
    const legacy = fakeBackend()
    const h = makeVersionedDeps({
      makeBackend: () => legacy,
      lease: {
        acquire: async () => null,
        isAvailable: () => {
          throw new Error('probe failed')
        },
      },
    })
    await createCloudSyncRunner(h.deps).run()
    expect(legacy.putCount).toBe(1)
    expect(h.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已上传')
  })

  it('租约 acquire 抛错 → 视为不可用，本轮回退旧路径', async () => {
    const legacy = fakeBackend()
    const h = makeVersionedDeps({
      makeBackend: () => legacy,
      lease: {
        acquire: async () => {
          throw new Error('ipc failed')
        },
      },
    })
    await createCloudSyncRunner(h.deps).run()
    expect(legacy.putCount).toBe(1)
    expect(h.onError).not.toHaveBeenCalled()
    expect(h.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已上传')
  })

  it('busy 且租约可用（isAvailable=true）→ 跳过态零写 + 零后端/keep 名单请求（readPath 延迟至租约后）', async () => {
    const busyLease: SyncLease = { acquire: vi.fn(async () => null), isAvailable: () => true }
    const replicaBackend = fakeBackend()
    replicaBackend.listBackups = vi.fn(async () => [])
    const makeBackend = vi.fn(() => replicaBackend)
    const h = makeVersionedDeps({
      lease: busyLease,
      loadSources: async () => [
        { source: source('s1'), cred: WEBDAV_CRED },
        {
          source: source('s2', { role: 'replica', retention: { type: 'keep', n: 2 } }),
          cred: { ...WEBDAV_CRED, objectPath: 'keepdir/totp-backup.totpbackup' },
        },
      ],
      makeBackend,
    })
    await createCloudSyncRunner(h.deps).run()
    expect(busyLease.acquire).toHaveBeenCalledWith('s1')
    expect(makeBackend).not.toHaveBeenCalled() // 判忙先于 makeBackend（keep replica latestKeepPath 未触发）
    expect(replicaBackend.listBackups).not.toHaveBeenCalled()
    expect(h.store.puts).toBe(0)
    expect(h.states.save).not.toHaveBeenCalled()
    expect(h.recordStatus).toHaveBeenCalledWith(null, '另一上下文正在同步')
    expect(h.onProgress).toHaveBeenCalledWith(2, 2)
  })

  it('ineligible：租约工厂抛错 → 视同无租约回退旧路径（不中断整轮）', async () => {
    const legacy = fakeBackend()
    const h = makeVersionedDeps({
      makeBackend: () => legacy,
      makeSyncLease: () => {
        throw new Error('locks 不可用')
      },
    })
    await createCloudSyncRunner(h.deps).run()
    expect(legacy.putCount).toBe(1)
    expect(h.onError).not.toHaveBeenCalled()
    expect(h.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已上传')
  })

  it('ineligible：版本化 deps 缺失（无 makeSyncStore）→ 旧路径原样（既有测试 mock 兼容）', async () => {
    const legacy = fakeBackend()
    const h = makeVersionedDeps({ makeBackend: () => legacy })
    delete (h.deps as Partial<CloudRunnerDeps>).makeSyncStore
    await createCloudSyncRunner(h.deps).run()
    expect(legacy.putCount).toBe(1)
    expect(h.makeSyncLease).not.toHaveBeenCalled()
    expect(h.states.save).not.toHaveBeenCalled()
  })

  it('v2 primary busy（租约被占）：记跳过态、零写入零状态推导零冲突回调、不触发旧路径', async () => {
    const busyLease: SyncLease = { acquire: vi.fn(async () => null) }
    const legacy = fakeBackend()
    const h = makeVersionedDeps({ lease: busyLease, makeBackend: () => legacy })
    await createCloudSyncRunner(h.deps).run()
    expect(busyLease.acquire).toHaveBeenCalledWith('s1')
    expect(h.store.puts).toBe(0)
    expect(h.store.deletes).toBe(0)
    expect(h.states.save).not.toHaveBeenCalled()
    expect(h.persistAdopted).not.toHaveBeenCalled()
    expect(h.onVersionedConflicts).not.toHaveBeenCalled()
    expect(legacy.putCount).toBe(0)
    expect(h.saveContentHash).not.toHaveBeenCalled()
    expect(h.recordStatus).toHaveBeenCalledWith(null, '另一上下文正在同步')
    expect(h.onProgress).toHaveBeenCalledWith(1, 1)
    expect(h.onConflicts).toHaveBeenCalledWith(0)
    // manual/pull 同样走 busy 跳过态（manual 无预览确认门）
    const onManualConfirm = vi.fn(async () => true)
    for (const mode of ['manual', 'pull'] as const) {
      const h2 = makeVersionedDeps({ lease: { acquire: async () => null }, onManualConfirm })
      await createCloudSyncRunner(h2.deps).run(mode)
      expect(h2.recordStatus).toHaveBeenCalledWith(null, '另一上下文正在同步')
      expect(h2.store.puts).toBe(0)
      expect(onManualConfirm).not.toHaveBeenCalled()
    }
  })

  it('manual v2 无预览确认门：不经 preview/onManualConfirm，直接 apply 上传', async () => {
    const onManualConfirm = vi.fn(async () => false)
    const h = makeVersionedDeps({ onManualConfirm })
    await createCloudSyncRunner(h.deps).run('manual')
    expect(onManualConfirm).not.toHaveBeenCalled()
    expect(h.store.puts).toBeGreaterThanOrEqual(2)
    expect(h.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已上传')
  })

  it('锁定态零网络：不读源/不调租约与 store 工厂/不建后端，仅记锁定跳过态', async () => {
    const h = makeVersionedDeps({ isLocked: () => true })
    await createCloudSyncRunner(h.deps).run()
    expect(h.loadSources).not.toHaveBeenCalled()
    expect(h.makeSyncLease).not.toHaveBeenCalled()
    expect(h.makeSyncStore).not.toHaveBeenCalled()
    expect(h.makeBackend).not.toHaveBeenCalled()
    expect(h.store.puts).toBe(0)
    expect(h.recordStatus).toHaveBeenCalledWith(null, '库已锁定')
    // 无口令同口径
    const h2 = makeVersionedDeps({ getSecret: () => null })
    await createCloudSyncRunner(h2.deps).run()
    expect(h2.loadSources).not.toHaveBeenCalled()
    expect(h2.makeSyncLease).not.toHaveBeenCalled()
    expect(h2.recordStatus).toHaveBeenCalledWith(null, '未设置备份口令')
  })
})

describe('版本化 pull 通道与 auto 内容门（R-01/R-04）', () => {
  it('pull v2：本地领先零云写（pending 状态落盘、记待上传而非已上传/已是最新）', async () => {
    const h = makeVersionedDeps()
    await createCloudSyncRunner(h.deps).run('pull')
    expect(h.store.puts).toBe(0)
    expect(h.store.deletes).toBe(0)
    expect(h.persistAdopted).not.toHaveBeenCalled()
    expect(h.states.save).toHaveBeenCalledWith('s1', expect.objectContaining({ pendingPublish: true }))
    expect(h.recordStatus).toHaveBeenLastCalledWith(true, 's1: 待上传')
    expect(h.saveContentHash).not.toHaveBeenCalled() // pull 轮不推内容门基线
  })

  it('pull v2 合并：远端新头与本地改动合并落地本地（persistAdopted 一次），零云写；下轮 pull 稳定 in-sync', async () => {
    const shared = fakeSyncStore()
    // 设备 B 先上传（根修订含条目 b）
    const statesB = versionedStateBag()
    const vaultB = vault([entry('b', { label: 'B' })])
    const b = makeVersionedDeps({
      store: shared, states: statesB, lease: new MemorySyncLease(),
      getVaultJson: () => vaultB, deviceId: async () => 'dev-b',
    })
    await createCloudSyncRunner(b.deps).run()
    expect(shared.puts).toBeGreaterThanOrEqual(2)
    // 设备 A 本地有 A 条目 → pull 合并，零云写
    const statesA = versionedStateBag()
    let vaultA = VA
    const persistAdopted = vi.fn(async (json: string) => {
      vaultA = json
    })
    const a = makeVersionedDeps({
      store: shared, states: statesA, lease: new MemorySyncLease(),
      getVaultJson: () => vaultA, deviceId: async () => 'dev-a', persistAdopted,
    })
    const before = shared.snapshot()
    await createCloudSyncRunner(a.deps).run('pull')
    expect(shared.puts).toBe(before.puts)
    expect(shared.deletes).toBe(before.deletes)
    expect(persistAdopted).toHaveBeenCalledTimes(1)
    const merged = JSON.parse(persistAdopted.mock.calls[0]![0] as string) as { entries: Array<{ uuid: string }> }
    expect(merged.entries.map((e) => e.uuid).sort()).toEqual(['a', 'b'])
    expect(statesA.map.get('s1')?.pendingPublish).toBe(true)
    expect(a.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已合并')
    expect(a.saveContentHash).not.toHaveBeenCalled()
    // 第二轮 pull：本地已与 pending 头一致 → in-sync 稳定态，仍零写
    const before2 = shared.snapshot()
    await createCloudSyncRunner(a.deps).run('pull')
    expect(shared.puts).toBe(before2.puts)
    expect(shared.deletes).toBe(before2.deletes)
    expect(persistAdopted).toHaveBeenCalledTimes(1)
    expect(a.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已是最新')
  })

  it('R-01 auto 内容门命中不阻断 v2 拉取：降级 pull 仍拉到对端新头且零写云；下轮完整轮补 ref/刷基线；不重复 persist', async () => {
    const shared = fakeSyncStore()
    let vaultA = VA
    const persistAdoptedA = vi.fn(async (json: string) => {
      vaultA = json
    })
    const statesA = versionedStateBag()
    const a = makeVersionedDeps({
      store: shared, states: statesA, lease: new MemorySyncLease(),
      getVaultJson: () => vaultA, deviceId: async () => 'dev-a', persistAdopted: persistAdoptedA,
    })
    await createCloudSyncRunner(a.deps).run() // 首轮：A 上传，内容门基线=hash(VA)
    expect(a.saveContentHash).toHaveBeenLastCalledWith(await contentHashVault(VA))
    expect(shared.map.has('refs/dev-a.json')).toBe(true)
    // 设备 B：先 pull 拿到 A 的修订作为基线（快进不改变 B 本地内容），再本地新增条目 → 提交 revB（revA 子修订）上传
    let vaultB = VA
    const statesB = versionedStateBag()
    const b = makeVersionedDeps({
      store: shared, states: statesB, lease: new MemorySyncLease(),
      getVaultJson: () => vaultB, deviceId: async () => 'dev-b',
    })
    await createCloudSyncRunner(b.deps).run('pull')
    expect(statesB.map.get('s1')?.headDoc?.id).toBeDefined()
    vaultB = vault([entry('a', { label: 'A', updatedAt: 1 }), entry('b', { label: 'B', updatedAt: 2 })], { updatedAt: 2 })
    await createCloudSyncRunner(b.deps).run()
    expect(shared.map.has('refs/dev-b.json')).toBe(true)
    // A 本地未改（内容门命中）→ 降级 pull 走 v2 pull：快进拉到 revB，本地落地一次，零云写
    const before = shared.snapshot()
    a.saveContentHash.mockClear()
    await createCloudSyncRunner(a.deps).run()
    expect(shared.puts).toBe(before.puts)
    expect(shared.deletes).toBe(before.deletes)
    expect(persistAdoptedA).toHaveBeenCalledTimes(1)
    expect(JSON.parse(persistAdoptedA.mock.calls[0]![0] as string)).toMatchObject({ entries: expect.any(Array) })
    expect(a.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已下载')
    expect(a.saveContentHash).not.toHaveBeenCalled() // pull 轮不推门基线
    // 下一轮 auto：内容已变 → 门未命中 → 完整 apply 轮：补写本端 ref 并把基线刷到新内容
    const before2 = shared.snapshot()
    await createCloudSyncRunner(a.deps).run()
    expect(shared.puts).toBe(before2.puts + 1) // 仅补写本端 ref（无新修订）
    expect(shared.deletes).toBe(before2.deletes)
    expect(a.saveContentHash).toHaveBeenLastCalledWith(await contentHashVault(vaultA))
    expect(a.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已是最新')
    expect(persistAdoptedA).toHaveBeenCalledTimes(1) // 全程不二次 persist
    // 第三轮 auto：内容门再次命中 → v2 pull in-sync 零写
    const before3 = shared.snapshot()
    await createCloudSyncRunner(a.deps).run()
    expect(shared.puts).toBe(before3.puts)
    expect(a.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已是最新')
  })

  it('pull v2 下载（快进）：persistAdopted 仅编排一次（不按 adopted 二次 persist）', async () => {
    const shared = fakeSyncStore()
    let vaultA = VA
    const persistAdoptedA = vi.fn(async (json: string) => {
      vaultA = json
    })
    const statesA = versionedStateBag()
    const a = makeVersionedDeps({
      store: shared, states: statesA, lease: new MemorySyncLease(),
      getVaultJson: () => vaultA, deviceId: async () => 'dev-a', persistAdopted: persistAdoptedA,
    })
    await createCloudSyncRunner(a.deps).run()
    let vaultB = VA
    const statesB = versionedStateBag()
    const b = makeVersionedDeps({
      store: shared, states: statesB, lease: new MemorySyncLease(),
      getVaultJson: () => vaultB, deviceId: async () => 'dev-b',
    })
    await createCloudSyncRunner(b.deps).run('pull')
    vaultB = vault([entry('a', { label: 'A', updatedAt: 1 }), entry('b', { label: 'B', updatedAt: 2 })], { updatedAt: 2 })
    await createCloudSyncRunner(b.deps).run()
    const before = shared.snapshot()
    a.saveContentHash.mockClear()
    await createCloudSyncRunner(a.deps).run('pull')
    expect(shared.puts).toBe(before.puts)
    expect(persistAdoptedA).toHaveBeenCalledTimes(1)
    expect(persistAdoptedA).toHaveBeenCalledWith(vaultB)
    expect(a.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已下载')
    expect(a.saveContentHash).not.toHaveBeenCalled()
  })

  it('pull v2 replica preview：零云写，replica 远端变更并入 final 本地落地', async () => {
    const shared = fakeSyncStore()
    const legacyReplica = fakeBackend(await (async () => {
      const env = await createSyncEnvelope(
        vault([entry('r', { label: 'R' })]), PW, 'fast',
        { rev: 2, deviceId: 'other', baseRev: 1, baseContentHash: await contentHashVault(VA) },
      )
      return bytesOf(JSON.stringify(env))
    })(), 'replica.totpbackup')
    let vaultA = VA
    const persistAdopted = vi.fn(async (json: string) => {
      vaultA = json
    })
    const h = makeVersionedDeps({
      store: shared,
      getVaultJson: () => vaultA,
      persistAdopted,
      loadSources: async () => [
        { source: source('s1'), cred: WEBDAV_CRED },
        { source: source('s2', { role: 'replica' }), cred: { ...WEBDAV_CRED, objectPath: 'replica.totpbackup' } },
      ],
      loadSyncState: async (id: string) => (id === 's2' ? { lastKnownRemoteRev: 1, baseSnapshot: VA } : { lastKnownRemoteRev: null, baseSnapshot: null }),
      makeBackend: (cred) => (cred.objectPath === 'replica.totpbackup' ? legacyReplica : fakeBackend()),
    })
    const before = shared.snapshot()
    await createCloudSyncRunner(h.deps).run('pull')
    expect(shared.puts).toBe(before.puts)
    expect(shared.deletes).toBe(before.deletes)
    expect(legacyReplica.putCount).toBe(0) // replica preview 零云写
    expect(persistAdopted).toHaveBeenCalled()
    const adopted = JSON.parse(persistAdopted.mock.calls[0]![0] as string) as { entries: Array<{ uuid: string }> }
    expect(adopted.entries.map((e) => e.uuid).sort()).toEqual(['a', 'r'])
    const call = vi.mocked(h.recordStatus).mock.calls.at(-1)!
    expect(call[0]).toBe(true)
    expect(call[1]).toContain('s1: 待上传') // pull 本地生成待发布修订 → 显式 pending 动作，不误报已是最新/已上传
    expect(call[1]).toContain('s2: ')
  })
})

describe('版本化旧格式迁移与旧路径回归（R-05）', () => {
  it.each(['v2', 'v3'] as const)('legacy reader 只读导入旧 %s 信封：旧对象不改写、本地与旧内容合并发布、旧状态键保留', async (kind) => {
    const oldVault = vault([entry('old', { label: 'OLD' })])
    const oldBytes = bytesOf(JSON.stringify(
      kind === 'v3'
        ? await createSyncEnvelope(oldVault, PW, 'fast', { rev: 1, deviceId: 'legacy-dev', baseRev: 0, baseContentHash: await contentHashVault(oldVault) })
        : await createBackupEnvelope(oldVault, PW, 'fast'),
    ))
    const legacy = fakeBackend(oldBytes)
    let vaultA = VA
    const persistAdopted = vi.fn(async (json: string) => {
      vaultA = json
    })
    const h = makeVersionedDeps({ makeBackend: () => legacy, persistAdopted })
    await createCloudSyncRunner(h.deps).run()
    // 旧对象原样保留（只 GET 无 PUT）
    expect(legacy.getCount).toBeGreaterThanOrEqual(1)
    expect(legacy.putCount).toBe(0)
    expect(legacy.store.get(PATH)).toEqual(oldBytes)
    // 本地旧条目 + 旧对象条目合并后经编排 applyVaultJson 落盘（仅一次）
    expect(persistAdopted).toHaveBeenCalledTimes(1)
    const merged = JSON.parse(persistAdopted.mock.calls[0]![0] as string) as { entries: Array<{ uuid: string }> }
    expect(merged.entries.map((e) => e.uuid).sort()).toEqual(['a', 'old'])
    // v2 状态记录旧对象 hash（首修订已发布到新命名空间）
    const saved = h.states.map.get('s1')!
    expect(saved.legacyImportedHash).toBe(await contentHashVault(oldVault))
    expect(saved.localHead).not.toBeNull()
    expect(h.store.puts).toBeGreaterThanOrEqual(2)
    // 首次迁移只读旧 SourceSyncState.baseSnapshot（只读不写回）
    expect(h.loadSyncState).toHaveBeenCalledTimes(1)
    expect(h.loadSyncState).toHaveBeenCalledWith('s1')
    expect(h.saveSyncState).not.toHaveBeenCalled()
    expect(h.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已上传')
  })

  it('首次迁移 host legacy reader 提供旧 baseSnapshot：单侧改不同字段自动三方合并无冲突；后续轮不再读旧状态', async () => {
    const baseVault = vault([entry('a', { issuer: 'BaseIssuer', note: 'base-note' })])
    const oldVault = vault([entry('a', { issuer: 'LegacyIssuer', note: 'base-note' })])
    const localVault = vault([entry('a', { issuer: 'BaseIssuer', note: 'LocalNote' })])
    const oldBytes = bytesOf(JSON.stringify(await createBackupEnvelope(oldVault, PW, 'fast')))
    const legacy = fakeBackend(oldBytes)
    let currentVault = localVault
    const persistAdopted = vi.fn(async (json: string) => {
      currentVault = json
    })
    const loadSyncState = vi.fn(async (_id: string) => ({ lastKnownRemoteRev: 1, baseSnapshot: baseVault }))
    const h = makeVersionedDeps({
      getVaultJson: () => currentVault,
      makeBackend: () => legacy,
      persistAdopted,
      loadSyncState,
    })
    await createCloudSyncRunner(h.deps).run()
    expect(loadSyncState).toHaveBeenCalledTimes(1)
    expect(loadSyncState).toHaveBeenCalledWith('s1')
    expect(h.saveSyncState).not.toHaveBeenCalled()
    const saved = h.states.map.get('s1')!
    expect(saved.workingMeta.conflicts).toEqual([])
    expect(saved.headDoc!.conflicts).toEqual([])
    expect(saved.headDoc!.vault.entries[0]).toMatchObject({ issuer: 'LegacyIssuer', note: 'LocalNote' })
    expect(persistAdopted).toHaveBeenCalled()
    expect(h.onVersionedConflicts).toHaveBeenLastCalledWith([], 's1')
    expect(legacy.putCount).toBe(0)
    expect(legacy.store.get(PATH)).toEqual(oldBytes)
    // 第二轮：headDoc 已存在，host 不再读取旧 SourceSyncState（旧对象 hash 未变直接跳过导入）
    const mark = h.store.snapshot()
    await createCloudSyncRunner(h.deps).run()
    expect(loadSyncState).toHaveBeenCalledTimes(1)
    expect(h.store.puts).toBe(mark.puts)
    expect(legacy.putCount).toBe(0)
  })

  it('旧对象错口令（英文底层错误）映射为既有中文「云端备份口令不匹配，无法合并——请确认口令或手动下载处理」', async () => {
    const oldVault = vault([entry('old', { label: 'OLD' })])
    const oldBytes = bytesOf(JSON.stringify(await createBackupEnvelope(oldVault, '另一个口令', 'fast')))
    const legacy = fakeBackend(oldBytes)
    const h = makeVersionedDeps({ makeBackend: () => legacy })
    await createCloudSyncRunner(h.deps).run()
    expect(legacy.putCount).toBe(0)
    expect(h.states.save).not.toHaveBeenCalled()
    const msg = '云端备份口令不匹配，无法合并——请确认口令或手动下载处理'
    expect(h.recordStatus).toHaveBeenLastCalledWith(false, `s1: 失败（${msg}）`)
    expect(h.onAuthFailure).not.toHaveBeenCalled()
  })

  it('旧对象非信封结构（valid JSON 但 invalid envelope）→ 原样上抛英文错误（非错口令不误映射）', async () => {
    const legacy = fakeBackend(bytesOf('{}'))
    const h = makeVersionedDeps({ makeBackend: () => legacy })
    await createCloudSyncRunner(h.deps).run()
    expect(h.recordStatus).toHaveBeenLastCalledWith(false, 's1: 失败（invalid backup envelope）')
  })

  it('旧对象信封 JSON 损坏 → primary 失败不中断（状态不落盘、记录失败摘要、不吞错）', async () => {
    const legacy = fakeBackend(bytesOf('not-json'))
    const h = makeVersionedDeps({ makeBackend: () => legacy })
    await expect(createCloudSyncRunner(h.deps).run()).resolves.toBeUndefined()
    expect(legacy.putCount).toBe(0)
    expect(h.states.save).not.toHaveBeenCalled()
    expect(h.recordStatus).toHaveBeenLastCalledWith(false, 's1: 失败（旧格式对象无效：信封 JSON 无法解析）')
    expect(h.saveContentHash).toHaveBeenLastCalledWith(null)
  })
})

describe('版本化错误分类、replica 隔离与冲突回调（L-07/R-04）', () => {
  it.each([401, 403])('primary 结构化 HTTP %i → onAuthFailure(消息, status) + 失败摘要 + 基线 null', async (status) => {
    const store = fakeSyncStore()
    store.list = async () => {
      throw new CloudHttpError('WebDAV', status)
    }
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const h = makeVersionedDeps({ store })
      await createCloudSyncRunner(h.deps).run()
      const msg = `WebDAV 请求失败（HTTP ${status}）`
      expect(h.onAuthFailure).toHaveBeenCalledWith(msg, status)
      expect(h.recordStatus).toHaveBeenLastCalledWith(false, `s1: 失败（${msg}）`)
      expect(h.saveContentHash).toHaveBeenLastCalledWith(null)
      expect(h.states.save).not.toHaveBeenCalled()
      expect(h.persistAdopted).not.toHaveBeenCalled()
      expect(errorSpy).toHaveBeenCalledWith('[cloudRunner]', 's1', 'failed:', msg, status)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('primary 无结构化 status 的 403 消息 → 定界匹配 onAuthFailure（单参调用形态）', async () => {
    const store = fakeSyncStore()
    store.list = async () => {
      throw new Error('S3 请求失败（HTTP 403）')
    }
    const h = makeVersionedDeps({ store })
    await createCloudSyncRunner(h.deps).run()
    expect(h.onAuthFailure).toHaveBeenCalledTimes(1)
    expect(h.onAuthFailure).toHaveBeenCalledWith('S3 请求失败（HTTP 403）')
  })

  it('非凭据错误不触发 onAuthFailure；失败摘要单行截断（错误含换行）', async () => {
    const store = fakeSyncStore()
    store.list = async () => {
      throw new CloudHttpError('WebDAV', 500, { method: 'PROPFIND', url: 'https://dav/sync', bodySnippet: 'oops' })
    }
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const h = makeVersionedDeps({ store })
      await createCloudSyncRunner(h.deps).run()
      expect(h.onAuthFailure).not.toHaveBeenCalled()
      const summary = vi.mocked(h.recordStatus).mock.calls.at(-1)![1] as string
      expect(summary).not.toContain('\n')
      expect(summary).toContain('s1: 失败（WebDAV 请求失败（HTTP 500）：PROPFIND https://dav/sync oops）')
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('L-07 primary + 两 replica 其一失败：primary v2 落地、成功 replica 收敛、失败 replica 不影响其余，下轮重试成功', async () => {
    const shared = fakeSyncStore()
    const goodReplica = fakeBackend()
    let failReplica = true
    const badReplica = fakeBackend()
    const origExists = badReplica.exists.bind(badReplica)
    badReplica.exists = async (path: string) => {
      if (failReplica) throw new CloudHttpError('WebDAV', 500)
      return origExists(path)
    }
    const states = versionedStateBag()
    const h = makeVersionedDeps({
      store: shared,
      states,
      loadSources: async () => [
        { source: source('s1'), cred: WEBDAV_CRED },
        { source: source('s2', { role: 'replica' }), cred: { ...WEBDAV_CRED, objectPath: 'r1.totpbackup' } },
        { source: source('s3', { role: 'replica' }), cred: { ...WEBDAV_CRED, objectPath: 'r2.totpbackup' } },
      ],
      makeBackend: (cred) => {
        if (cred.objectPath === 'r1.totpbackup') return goodReplica
        if (cred.objectPath === 'r2.totpbackup') return badReplica
        return fakeBackend()
      },
    })
    await createCloudSyncRunner(h.deps).run()
    // primary v2 已落地并前移 head；成功 replica 收敛；失败 replica 状态原样
    expect(states.map.get('s1')?.localHead).not.toBeNull()
    expect(goodReplica.putCount).toBeGreaterThanOrEqual(1)
    expect(badReplica.putCount).toBe(0)
    expect(h.saveSyncState).toHaveBeenCalledWith('s2', expect.objectContaining({ baseSnapshot: VA }))
    expect(h.saveSyncState).toHaveBeenCalledWith('s3', { lastKnownRemoteRev: null, baseSnapshot: null })
    expect(h.saveContentHash).toHaveBeenLastCalledWith(null) // 部分失败不被门吸收
    const summary = vi.mocked(h.recordStatus).mock.calls.at(-1)![1] as string
    expect(summary).toContain('s1: 已上传')
    expect(summary).toContain('s2: 已上传')
    expect(summary).toContain('s3: 失败（WebDAV 请求失败（HTTP 500））')
    expect(vi.mocked(h.recordStatus).mock.calls.at(-1)![0]).toBe(false)
    expect(h.onProgress).toHaveBeenCalledWith(1, 3)
    expect(h.onProgress).toHaveBeenCalledWith(2, 3)
    expect(h.onProgress).toHaveBeenCalledWith(3, 3)
    expect(h.onAuthFailure).not.toHaveBeenCalled()
    // 解除故障再同步：失败 replica 下轮收敛成功（primary 已无新变更 → in-sync）
    failReplica = false
    await createCloudSyncRunner(h.deps).run()
    expect(badReplica.putCount).toBeGreaterThanOrEqual(1)
    expect(vi.mocked(h.recordStatus).mock.calls.at(-1)![0]).toBe(true)
    expect(h.saveContentHash).toHaveBeenLastCalledWith(await contentHashVault(VA))
  })

  it('primary 失败且 replica 收敛落盘失败 → 编排合并错误上抛：onError + 失败摘要 + 进度结清', async () => {
    const store = fakeSyncStore()
    store.list = async () => {
      throw new Error('primary boom')
    }
    const replicaContent = vault([entry('b', { label: 'B' })])
    const replicaBackend = fakeBackend(
      bytesOf(JSON.stringify(await createSyncEnvelope(
        replicaContent, PW, 'fast',
        { rev: 2, deviceId: 'other', baseRev: 1, baseContentHash: await contentHashVault(VA) },
      ))),
      'r1.totpbackup',
    )
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const h = makeVersionedDeps({
        store,
        loadSources: async () => [
          { source: source('s1'), cred: WEBDAV_CRED },
          { source: source('s2', { role: 'replica' }), cred: { ...WEBDAV_CRED, objectPath: 'r1.totpbackup' } },
        ],
        loadSyncState: async (id: string) => (id === 's2' ? { lastKnownRemoteRev: 1, baseSnapshot: VA } : { lastKnownRemoteRev: null, baseSnapshot: null }),
        makeBackend: (cred) => (cred.objectPath === 'r1.totpbackup' ? replicaBackend : fakeBackend()),
        persistAdopted: vi.fn(async () => {
          throw new Error('apply boom')
        }),
      })
      await expect(createCloudSyncRunner(h.deps).run()).resolves.toBeUndefined()
      expect(h.onError).toHaveBeenCalledTimes(1)
      expect((h.onError.mock.calls[0]![0] as Error).message).toContain('primary boom')
      expect((h.onError.mock.calls[0]![0] as Error).message).toContain('apply boom')
      const call = vi.mocked(h.recordStatus).mock.calls.at(-1)!
      expect(call[0]).toBe(false)
      expect(call[1]).toContain('primary boom')
      expect(h.onProgress).toHaveBeenCalledWith(2, 2)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('replica 凭据失效 401 → onAuthFailure(消息, 401) 结构化透传（primary 成功仍上报）', async () => {
    const badReplica = fakeBackend()
    const origGet = badReplica.get.bind(badReplica)
    badReplica.get = async (path: string) => {
      if (path === 'r1.totpbackup') throw new CloudHttpError('WebDAV', 401)
      return origGet(path)
    }
    const shared = fakeSyncStore()
    const h = makeVersionedDeps({
      store: shared,
      loadSources: async () => [
        { source: source('s1'), cred: WEBDAV_CRED },
        { source: source('s2', { role: 'replica' }), cred: { ...WEBDAV_CRED, objectPath: 'r1.totpbackup' } },
      ],
      makeBackend: (cred) => (cred.objectPath === 'r1.totpbackup' ? badReplica : fakeBackend()),
    })
    await createCloudSyncRunner(h.deps).run()
    expect(h.onAuthFailure).toHaveBeenCalledWith('WebDAV 请求失败（HTTP 401）', 401)
    const call = vi.mocked(h.recordStatus).mock.calls.at(-1)!
    expect(call[0]).toBe(false)
    expect(call[1]).toContain('s1: 已上传')
    expect(call[1]).toContain('s2: 失败（WebDAV 请求失败（HTTP 401））')
    expect(h.saveContentHash).toHaveBeenLastCalledWith(null)
  })

  it('replica 凭据失效无结构化 status（403 消息定界）→ onAuthFailure 单参调用形态', async () => {
    const badReplica = fakeBackend()
    badReplica.exists = async () => {
      throw new Error('WebDAV 请求失败（HTTP 403）')
    }
    const shared = fakeSyncStore()
    const h = makeVersionedDeps({
      store: shared,
      loadSources: async () => [
        { source: source('s1'), cred: WEBDAV_CRED },
        { source: source('s2', { role: 'replica' }), cred: { ...WEBDAV_CRED, objectPath: 'r1.totpbackup' } },
      ],
      makeBackend: (cred) => (cred.objectPath === 'r1.totpbackup' ? badReplica : fakeBackend()),
    })
    await createCloudSyncRunner(h.deps).run()
    expect(h.onAuthFailure).toHaveBeenCalledTimes(1)
    expect(h.onAuthFailure).toHaveBeenCalledWith('WebDAV 请求失败（HTTP 403）')
  })

  it('v2 primary 合并产出未裁决冲突：onVersionedConflicts 收 open 记录，onConflicts 汇总 legacy + v2 计数', async () => {
    const shared = fakeSyncStore()
    const statesA = versionedStateBag()
    let vaultA = VA
    const persistAdoptedA = vi.fn(async (json: string) => {
      vaultA = json
    })
    const a = makeVersionedDeps({
      store: shared, states: statesA, lease: new MemorySyncLease(),
      getVaultJson: () => vaultA, deviceId: async () => 'dev-a', persistAdopted: persistAdoptedA,
    })
    await createCloudSyncRunner(a.deps).run() // revA 根修订（label=A）
    // 设备 B：pull 拿到 revA 基线后改 label 并上传 revB
    let vaultB = VA
    const statesB = versionedStateBag()
    const b = makeVersionedDeps({
      store: shared, states: statesB, lease: new MemorySyncLease(),
      getVaultJson: () => vaultB, deviceId: async () => 'dev-b',
    })
    await createCloudSyncRunner(b.deps).run('pull')
    vaultB = vault([entry('a', { label: 'B-change', updatedAt: 1 })])
    await createCloudSyncRunner(b.deps).run()
    // 设备 A 同步改同一字段（与 revA 分叉）→ auto 合并产出 ConflictRecord
    vaultA = vault([entry('a', { label: 'A-change', updatedAt: 1 })])
    const conflictCount = vi.fn(() => 2) // 宿主 legacy 未裁决数
    const a2 = makeVersionedDeps({
      store: shared, states: statesA, lease: new MemorySyncLease(),
      getVaultJson: () => vaultA, deviceId: async () => 'dev-a', persistAdopted: persistAdoptedA,
      conflictCount,
    })
    await createCloudSyncRunner(a2.deps).run()
    expect(a2.onVersionedConflicts).toHaveBeenCalledTimes(1)
    expect(a2.onVersionedConflicts.mock.calls[0]![1]).toBe('s1')
    const records = a2.onVersionedConflicts.mock.calls[0]![0] as ConflictRecord[]
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ kind: 'entry', targetId: 'a', field: 'label', resolved: false })
    expect(records[0]!.sides.map((s) => s.value).sort()).toEqual(['A-change', 'B-change'])
    expect(a2.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已合并')
    expect(conflictCount).toHaveBeenCalled()
    expect(a2.onConflicts).toHaveBeenCalledWith(3) // legacy 2 + v2 open 1
    // 回退旧路径（租约不可用）→ v2 open 计数归零：onConflicts 仅剩 legacy conflictCount，无残留双计
    a2.deps.makeSyncLease = () => ({ acquire: async () => null, isAvailable: () => false })
    await createCloudSyncRunner(a2.deps).run()
    expect(a2.onConflicts).toHaveBeenLastCalledWith(2)
    // 宿主提供 versionedConflictCount 账本读取器时以账本为准：不再叠加内存计数（镜像后账本即计数源，
    // 避免 legacy + v2 双计）；回退旧路径时 legacy 计数不变
    const ledgerCount = vi.fn(() => 1)
    const a3 = makeVersionedDeps({
      store: shared, states: statesA, lease: new MemorySyncLease(),
      getVaultJson: () => vaultA, deviceId: async () => 'dev-a', persistAdopted: persistAdoptedA,
      conflictCount: () => 2, versionedConflictCount: ledgerCount,
    })
    await createCloudSyncRunner(a3.deps).run()
    expect(ledgerCount).toHaveBeenCalled()
    expect(a3.onConflicts).toHaveBeenLastCalledWith(3) // legacy 2 + 账本 v2 open 1（非 2+2）
  })

  it('runVersionedManual / isVersionedPrimarySource：eligible 走 v2 无确认门；ineligible/busy/不可用语义正确', async () => {
    // eligible：CloudCard 入口等价于 v2 manual apply（只写 SyncStore 命名空间、旧对象/旧状态不动）
    const legacy = fakeBackend()
    const h = makeVersionedDeps({ makeBackend: () => legacy })
    const runner = createCloudSyncRunner(h.deps)
    await expect(runner.isVersionedPrimarySource('s1')).resolves.toBe(true)
    await expect(runner.isVersionedPrimarySource('s2')).resolves.toBe(false)
    const res = await runner.runVersionedManual()
    expect(res).toEqual({ ok: true })
    expect(h.store.puts).toBeGreaterThanOrEqual(2)
    expect(legacy.putCount).toBe(0) // 不写旧单对象
    expect(h.saveSyncState).not.toHaveBeenCalled() // 不写旧 SourceSyncState
    expect(h.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已上传')
    expect(h.onConflicts).toHaveBeenCalledWith(0)
    // ineligible（无租约）：返回 null，零写入零状态（调用方继续旧手动流程）
    const legacy2 = fakeBackend()
    const h2 = makeVersionedDeps({ makeBackend: () => legacy2, makeSyncLease: () => null })
    const runner2 = createCloudSyncRunner(h2.deps)
    await expect(runner2.isVersionedPrimarySource('s1')).resolves.toBe(false)
    await expect(runner2.runVersionedManual()).resolves.toBeNull()
    expect(legacy2.putCount).toBe(0)
    expect(h2.store.puts).toBe(0)
    expect(h2.recordStatus).not.toHaveBeenCalled()
    // busy 且租约可用：handled（ok=false，不触发旧流程）
    const h3 = makeVersionedDeps({ lease: { acquire: async () => null, isAvailable: () => true } })
    await expect(createCloudSyncRunner(h3.deps).runVersionedManual()).resolves.toEqual({ ok: false, reason: 'busy' })
    expect(h3.recordStatus).toHaveBeenCalledWith(null, '另一上下文正在同步')
    // busy 且租约不可用：回退返回 null，零云请求
    const legacy4 = fakeBackend()
    const h4 = makeVersionedDeps({ makeBackend: () => legacy4, lease: { acquire: async () => null, isAvailable: () => false } })
    await expect(createCloudSyncRunner(h4.deps).runVersionedManual()).resolves.toBeNull()
    expect(legacy4.putCount).toBe(0)
    expect(h4.recordStatus).not.toHaveBeenCalled()
    // 锁定/无口令/空源/缺 deps：入口直接 null（不读源/不写）
    await expect(createCloudSyncRunner(makeVersionedDeps({ isLocked: () => true }).deps).runVersionedManual()).resolves.toBeNull()
    const locked = makeVersionedDeps({ getSecret: () => null })
    await expect(createCloudSyncRunner(locked.deps).runVersionedManual()).resolves.toBeNull()
    expect(locked.loadSources).not.toHaveBeenCalled()
    const empty = makeVersionedDeps({ loadSources: async () => [] })
    await expect(createCloudSyncRunner(empty.deps).runVersionedManual()).resolves.toBeNull()
    const noDeps = makeVersionedDeps()
    delete (noDeps.deps as Partial<CloudRunnerDeps>).makeSyncStore
    const rNo = createCloudSyncRunner(noDeps.deps)
    await expect(rNo.runVersionedManual()).resolves.toBeNull()
    await expect(rNo.isVersionedPrimarySource('s1')).resolves.toBe(false)
    // 入口内异常（makeSyncStore 抛错）：按 runOnce 同口径 onError + 失败摘要，返回 ok:false（不再回退旧流程）
    const boom = makeVersionedDeps({
      makeSyncStore: () => {
        throw new Error('store boom')
      },
    })
    const rBoom = createCloudSyncRunner(boom.deps)
    await expect(rBoom.runVersionedManual()).resolves.toEqual({ ok: false, reason: 'failed', detail: 'store boom' })
    expect(boom.onError).toHaveBeenCalled()
    expect(boom.recordStatus).toHaveBeenLastCalledWith(false, 'store boom')
    // isVersionedPrimarySource：loadSources 抛错 → false（不抛）
    const badLoad = makeVersionedDeps({
      loadSources: async () => {
        throw new Error('adapter failed')
      },
    })
    await expect(createCloudSyncRunner(badLoad.deps).isVersionedPrimarySource('s1')).resolves.toBe(false)
    // 静默不可用租约（acquire 可成功但 isAvailable=false）：入口/重置判定/auto fallback 统一按不可用处理
    const released = vi.fn(async () => {})
    const staticUnavailable: SyncLease = {
      acquire: vi.fn(async () => ({ release: released })),
      isAvailable: () => false,
    }
    const legacy5 = fakeBackend()
    const h5 = makeVersionedDeps({ makeBackend: () => legacy5, lease: staticUnavailable })
    const r5 = createCloudSyncRunner(h5.deps)
    await expect(r5.isVersionedPrimarySource('s1')).resolves.toBe(false)
    await expect(r5.runVersionedManual()).resolves.toBeNull()
    expect(legacy5.putCount).toBe(0)
    expect(h5.store.puts).toBe(0)
    await r5.run()
    expect(staticUnavailable.acquire).toHaveBeenCalledWith('s1')
    expect(released).toHaveBeenCalledTimes(1) // 获句柄后探测不可用 → 释放并回退旧路径
    expect(legacy5.putCount).toBe(1)
    expect(h5.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已上传')
    // 卡内草稿 pairs 覆盖：传 keep 草稿源 → 不 eligible 返回 null，不读持久化源；传 enabled 草稿覆盖生效
    const h6 = makeVersionedDeps({ makeBackend: () => fakeBackend() })
    const r6 = createCloudSyncRunner(h6.deps)
    await expect(r6.runVersionedManual([
      { source: source('s1', { retention: { type: 'keep', n: 2 } }), cred: WEBDAV_CRED },
    ])).resolves.toBeNull()
    expect(h6.loadSources).not.toHaveBeenCalled()
    expect(h6.store.puts).toBe(0)
    const h7 = makeVersionedDeps({ loadSources: async () => [] })
    const r7 = createCloudSyncRunner(h7.deps)
    await expect(r7.runVersionedManual([{ source: source('s1'), cred: WEBDAV_CRED }])).resolves.toEqual({ ok: true })
    expect(h7.loadSources).not.toHaveBeenCalled()
    expect(h7.store.puts).toBeGreaterThanOrEqual(2)
  })

  it('runVersionedManual 失败详情：primary 目标失败返回 reason=failed + detail 错误摘要，不触发旧流程', async () => {
    const failing = fakeSyncStore()
    failing.put = async () => { throw new Error('put boom') }
    const h = makeVersionedDeps({ store: failing })
    const res = await createCloudSyncRunner(h.deps).runVersionedManual()
    expect(res).toMatchObject({ ok: false, reason: 'failed' })
    expect(res?.detail).toContain('put boom')
    expect(h.recordStatus).toHaveBeenLastCalledWith(false, expect.stringContaining('put boom'))
  })

  it('v2 合并输出 replica 旧路径冲突记录 → onMergeConflicts 入库（fire-and-forget）', async () => {
    // 既有 legacy 合并夹具：本地 label=A-local，远端 label=A-other（base 声明 A）→ merged 冲突
    const sealed = async (content: string) => bytesOf(JSON.stringify(await createSyncEnvelope(
      content, PW, 'fast', { rev: 5, deviceId: 'dev-other', baseRev: 4, baseContentHash: await contentHashVault(VA) },
    )))
    const ac = vault([entry('a', { label: 'A-other', updatedAt: 9 })], { updatedAt: 5 })
    const replicaBackend = fakeBackend(await sealed(ac), 'r1.totpbackup')
    const localVault = vault([entry('a', { label: 'A-local', updatedAt: 1 })], { updatedAt: 3 })
    const onMergeConflicts = vi.fn((_conflicts: EntryConflict[]) => {
      throw new Error('merge cb boom')
    })
    const onVersionedConflicts = vi.fn((_records: ConflictRecord[]) => {
      throw new Error('versioned cb boom')
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const h = makeVersionedDeps({
        getVaultJson: () => localVault,
        loadSources: async () => [
          { source: source('s1'), cred: WEBDAV_CRED },
          { source: source('s2', { role: 'replica' }), cred: { ...WEBDAV_CRED, objectPath: 'r1.totpbackup' } },
        ],
        loadSyncState: async (id: string) => (id === 's2' ? { lastKnownRemoteRev: 1, baseSnapshot: VA } : { lastKnownRemoteRev: null, baseSnapshot: null }),
        makeBackend: (cred) => (cred.objectPath === 'r1.totpbackup' ? replicaBackend : fakeBackend()),
        onMergeConflicts,
        onVersionedConflicts,
      })
      await createCloudSyncRunner(h.deps).run()
      // 回调抛错被隔离：不中断 replica 旧状态回写/内容门基线/状态摘要/失败不扩散
      expect(onMergeConflicts).toHaveBeenCalledTimes(1)
      expect(onMergeConflicts.mock.calls[0]![0].map((c: { entryId: string }) => c.entryId)).toEqual(['a'])
      expect(onVersionedConflicts).toHaveBeenCalledTimes(1)
      expect(h.saveSyncState).toHaveBeenCalledWith('s2', expect.objectContaining({ baseSnapshot: expect.any(String) }))
      expect(h.saveContentHash).toHaveBeenLastCalledWith(expect.any(String))
      expect(h.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已上传; s2: 已合并')
      expect(h.onError).not.toHaveBeenCalled()
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })
})

describe('版本化 deps 齐备但 primary 不 eligible 的旧路径回归（R-04）', () => {
  it.each([
    ['无租约（makeSyncLease→null）', () => null as SyncLease | null],
    ['租约不可用（acquire null + isAvailable=false）', () => ({ acquire: async () => null, isAvailable: () => false }) as SyncLease],
  ])('manual：%s 回退旧 manual 预览+确认流（onManualConfirm 仍生效；确认后 apply 上传）', async (_label, leaseFactory) => {
    const ac = vault([entry('a', { label: 'A' }), entry('c', { label: 'C', updatedAt: 5 })], { updatedAt: 5 })
    const AB = vault([entry('a', { label: 'A' }), entry('b', { label: 'B', updatedAt: 2 })], { updatedAt: 3 })
    const remote = bytesOf(JSON.stringify(await createSyncEnvelope(
      ac, PW, 'fast', { rev: 5, deviceId: 'dev-other', baseRev: 4, baseContentHash: await contentHashVault(VA) },
    )))
    const legacy = fakeBackend(remote)
    const onManualConfirm = vi.fn(async (_preview: unknown) => true)
    const h = makeVersionedDeps({
      getVaultJson: () => AB,
      loadSources: vi.fn(async () => [{ source: source('s1'), cred: WEBDAV_CRED }]),
      loadSyncState: async () => ({ lastKnownRemoteRev: 1, baseSnapshot: VA }),
      makeBackend: () => legacy,
      makeSyncLease: leaseFactory,
      onManualConfirm,
    })
    await createCloudSyncRunner(h.deps).run('manual')
    expect(onManualConfirm).toHaveBeenCalledTimes(1)
    expect(onManualConfirm.mock.calls[0]![0]).toMatchObject({ sourceName: 's1' })
    expect(legacy.putCount).toBe(1)
    expect(h.persistAdopted).toHaveBeenCalledTimes(1)
    expect(h.store.puts).toBe(0) // 未走 v2
    expect(h.states.save).not.toHaveBeenCalled()
    // manual 探测 + preview 复用预读 pairs（probe 1 次 + apply 1 次 = 2 次 loadSources）
    expect(h.deps.loadSources).toHaveBeenCalledTimes(2)
    expect(h.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已合并')
  })

  it('v2 replica 基线回写逐源隔离（在途锁定 seal 拒绝）→ 不中断其余源，内容门基线置 null 防吸收', async () => {
    const shared = fakeSyncStore()
    const h = makeVersionedDeps({
      store: shared,
      loadSources: async () => [
        { source: source('s1'), cred: WEBDAV_CRED },
        { source: source('s2', { role: 'replica' }), cred: { ...WEBDAV_CRED, objectPath: 'r1.totpbackup' } },
      ],
      makeBackend: () => fakeBackend(),
      saveSyncState: vi.fn(async (id: string) => {
        if (id === 's2') throw new Error('vault locked')
      }),
    })
    await expect(createCloudSyncRunner(h.deps).run()).resolves.toBeUndefined()
    expect(h.deps.saveSyncState).toHaveBeenCalledWith('s2', expect.any(Object))
    expect(h.onError).not.toHaveBeenCalled()
    expect(h.saveContentHash).toHaveBeenLastCalledWith(null)
    expect(h.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已上传; s2: 已上传')
  })

  it('v2 replica 旧路径 keep 源：收敛上传新时间戳对象后执行滚动清理并回调 onRetentionDeleted', async () => {
    const shared = fakeSyncStore()
    const keepBackend = fakeBackend()
    keepBackend.listBackups = async () => [...keepBackend.store.keys()]
    const onRetentionDeleted = vi.fn()
    const h = makeVersionedDeps({
      store: shared,
      loadSources: async () => [
        { source: source('s1'), cred: WEBDAV_CRED },
        {
          source: source('s2', { role: 'replica', retention: { type: 'keep', n: 1 } }),
          cred: { ...WEBDAV_CRED, objectPath: 'keepdir/totp-backup.totpbackup' },
        },
      ],
      makeBackend: (cred) => (cred.objectPath?.startsWith('keepdir') ? keepBackend : fakeBackend()),
      onRetentionDeleted,
    })
    await createCloudSyncRunner(h.deps).run()
    expect([...keepBackend.store.keys()][0]).toMatch(/^keepdir\/vault-\d{8}-\d{6}\.totpbackup$/)
    expect(onRetentionDeleted).toHaveBeenCalledWith('s2', 0)
    expect(h.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已上传; s2: 已上传')
  })
})
