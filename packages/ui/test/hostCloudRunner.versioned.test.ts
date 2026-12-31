/**
 * host createCloudSyncRunnerForStore 版本化装配（Task 14）：
 * - v2 状态经 core load/saveVersionedSyncState + 与旧 rev 基线同款 createRevSeal 落 cloudSyncStateV2
 *   （旧 cloudSyncState 键保持不动；加密启用时整状态以 DEK 密文落盘，明文不落盘）；
 * - makeSyncStore / makeSyncLease / onVersionedConflicts 经 overrides 注入（缺省 makeSyncLease 不传
 *   → runner 不 eligible 回退旧同步路径）；
 * - 真实 ui runner 经 host 装配跑通 v2 上传/合并冲突回调（mock 仅替换 createCloudBackend 防真网）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, ref } from 'vue'
import {
  MemorySyncLease, createMemoryStorage, saveSources,
  type BackupSource, type CloudBackend, type CloudCred, type ConflictRecord, type SyncStore,
  type VersionedConflictEntry, type VersionedSyncState,
} from '@totp/core'
import { createCloudBackend } from '@totp/ui'
import { createCloudSyncRunnerForStore, type CloudRunnerOverrides } from '../src/host/cloudRunner'
import { createTestI18n } from './helpers/i18n'

const PW = 'pw'
const testT = createTestI18n().global.t
const t = (key: string, params: Record<string, unknown> = {}): string => testT(key, params)

const entry = (uuid: string, over: Record<string, unknown> = {}) => ({
  uuid, type: 'totp', issuer: 'I', label: uuid, secret: 'JBSWY3DPEHPK3PXP',
  algorithm: 'SHA1', digits: 6, period: 30, tagIds: [], order: 0, createdAt: 1, updatedAt: 1, ...over,
})
const vault = (entries: unknown[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({ version: 2, entries, tags: [], updatedAt: 1, ...extra })

const WEBDAV_CRED: CloudCred = { backend: 'webdav', serverUrl: 'https://dav', username: 'u', password: 'p' }
const src = (id: string, over: Partial<BackupSource> = {}): BackupSource => ({
  id, kind: 'webdav', name: id, retention: { type: 'overwrite' }, enabled: true, role: 'primary', ...over,
})

/** 旧单对象后端（host 的 makeBackend 经 mock 的 createCloudBackend 返回，避免真实网络） */
function fakeBackend() {
  const store = new Map<string, Uint8Array>()
  const b = {
    id: 'webdav' as const,
    store,
    putCount: 0,
    async put(path: string, data: Uint8Array) {
      b.putCount++
      store.set(path, data)
    },
    async get(path: string) {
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

interface FakeSyncStore extends SyncStore {
  map: Map<string, Uint8Array>
  puts: number
  snapshot(): { puts: number; size: number }
}
function fakeSyncStore(): FakeSyncStore {
  const map = new Map<string, Uint8Array>()
  const s: FakeSyncStore = {
    map,
    puts: 0,
    snapshot: () => ({ puts: s.puts, size: map.size }),
    async list(prefix) {
      return [...map.keys()].filter((k) => k.startsWith(prefix)).sort()
    },
    async get(key) {
      const bytes = map.get(key)
      return bytes === undefined ? null : new Uint8Array(bytes) // jsdom realm 视图（同 cloudRunner.versioned 注）
    },
    async put(key, data) {
      s.puts++
      map.set(key, new Uint8Array(data))
    },
    async delete(key) {
      map.delete(key)
    },
  }
  return s
}

const mockState = vi.hoisted(() => ({ backend: (() => null) as unknown as () => CloudBackend }))
vi.mock('@totp/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@totp/ui')>()
  const { vi: v } = await import('vitest')
  return {
    ...actual,
    createCloudBackend: v.fn((_cred: CloudCred) => mockState.backend!()),
  }
})

beforeEach(() => {
  // 默认旧单对象后端为空（legacy reader 读不到旧对象）；单测可按需替换
  mockState.backend = () => fakeBackend()
  vi.mocked(createCloudBackend).mockClear()
})

/** host 工厂消费的最小 VueStore 替身（ref 语义成员 + 密封/seal 与冲突 op） */
function makeStore(vaultJson: string, over: Record<string, unknown> = {}) {
  const versionedConflicts = ref<VersionedConflictEntry[]>([])
  const versionedConflictCount = computed(() => versionedConflicts.value.filter((e) => !e.record.resolved).length)
  const s = {
    locked: ref(false),
    backupSecret: ref<string | null>(PW),
    vault: JSON.parse(vaultJson) as unknown,
    credsCache: ref<Record<string, CloudCred>>({ s1: WEBDAV_CRED }),
    settings: { backupKdfProfile: 'fast' as const },
    conflictCount: ref(0),
    versionedConflicts,
    versionedConflictCount,
    replaceAllOp: vi.fn(async (v: unknown) => {
      s.vault = v
    }),
    addMergeConflictsOp: vi.fn(async () => {}),
    addVersionedConflictsOp: vi.fn(async (sourceId: string, records: ConflictRecord[]) => {
      versionedConflicts.value = [
        ...versionedConflicts.value.filter((e) => e.sourceId !== sourceId),
        ...records.filter((r) => !r.resolved).map((record) => ({ sourceId, record })),
      ]
    }),
    resolveVersionedConflictOp: vi.fn(async () => {}),
    setVersionedConflictResolver: vi.fn(),
    sealWithDek: vi.fn(async (_plain: string): Promise<string | null> => null),
    unsealWithDek: vi.fn(async (_sealed: string): Promise<string | null> => null),
    ...over,
  }
  return s
}

async function seededAdapter(sources: BackupSource[], deviceId?: string) {
  const adapter = createMemoryStorage()
  await saveSources(adapter, sources)
  if (deviceId) await adapter.set('cloudDeviceId', deviceId)
  return adapter
}

function makeOverrides(over: Partial<CloudRunnerOverrides> & Record<string, unknown> = {}) {
  const contentHash = new Map<string, string>()
  const o: CloudRunnerOverrides = {
    t,
    contentHash: {
      load: vi.fn(async () => contentHash.get('h') ?? null),
      save: vi.fn(async (h: string | null) => {
        if (h === null) contentHash.delete('h')
        else contentHash.set('h', h)
      }),
    },
    saveConflictBackup: vi.fn(async () => null),
    retentionNote: () => null,
    recordStatus: vi.fn(),
    ...over,
  }
  return { o, contentHash }
}

describe('host createCloudSyncRunnerForStore 版本化装配', () => {
  it('v2 状态经 createRevSeal 密封落 cloudSyncStateV2（明文库回落/加密库密文），旧 cloudSyncState 键保持为空', async () => {
    // 明文库（sealWithDek→null 回落明文）
    const adapter = await seededAdapter([src('s1')], 'dev-a')
    const shared = fakeSyncStore()
    const lease = new MemorySyncLease()
    const makeSyncLease = vi.fn(() => lease)
    const makeSyncStore = vi.fn(() => shared)
    const onVersionedConflicts = vi.fn()
    const { o } = makeOverrides({ makeSyncLease, makeSyncStore, onVersionedConflicts })
    o.contentHash.load = vi.fn(async () => null)
    const store = makeStore(vault([entry('a', { label: 'A' })]))
    await createCloudSyncRunnerForStore(store as never, adapter, o).run('auto')
    expect(makeSyncLease).toHaveBeenCalledWith('s1')
    expect(makeSyncStore).toHaveBeenCalled()
    expect(shared.puts).toBeGreaterThanOrEqual(2)
    const raw = await adapter.get('cloudSyncStateV2')
    expect(raw).toContain('"s1"')
    expect(raw).toContain('localHead')
    expect(await adapter.get('cloudSyncState')).toBeNull() // 旧 SourceSyncState 键不写（保留供回退）
    expect(onVersionedConflicts).toHaveBeenCalledWith([], 's1')
    expect(store.setVersionedConflictResolver).toHaveBeenCalledWith(expect.any(Function))
    expect(o.recordStatus).toHaveBeenCalledWith(true, 's1: 已上传', [])

    // 加密库（sealWithDek 非空）：整状态以 DEK 密文落盘，明文不落盘；unseal 可读回并继续续用
    const adapterEnc = await seededAdapter([src('s1')], 'dev-a')
    const sharedEnc = fakeSyncStore()
    const encStore = makeStore(vault([entry('a', { label: 'A' })]), {
      sealWithDek: vi.fn(async (plain: string) => `ENC:${btoa(plain)}`),
      unsealWithDek: vi.fn(async (sealed: string) => (sealed.startsWith('ENC:') ? atob(sealed.slice(4)) : null)),
    })
    const { o: oEnc } = makeOverrides({
      makeSyncLease: () => new MemorySyncLease(),
      makeSyncStore: () => sharedEnc,
    })
    await createCloudSyncRunnerForStore(encStore as never, adapterEnc, oEnc).run('auto')
    const rawEnc = (await adapterEnc.get('cloudSyncStateV2'))!
    expect(rawEnc.startsWith('ENC:')).toBe(true)
    expect(rawEnc).not.toContain('localHead')
    const decoded = JSON.parse(atob(rawEnc.slice(4))) as Record<string, VersionedSyncState>
    expect(decoded['s1']?.localHead).toEqual(expect.any(String))
    // 第二轮：unseal 读回状态，稳定 in-sync（零新 PUT，状态仍是同一 head）
    const before = sharedEnc.puts
    await createCloudSyncRunnerForStore(encStore as never, adapterEnc, oEnc).run('auto')
    expect(sharedEnc.puts).toBe(before)
    expect(encStore.unsealWithDek).toHaveBeenCalled()
  })

  it('缺省不传 makeSyncLease → v2 不 eligible 回退旧路径（旧对象 PUT + 旧 cloudSyncState 落盘，cloudSyncStateV2 不写）', async () => {
    const adapter = await seededAdapter([src('s1')], 'dev-a')
    const legacy = fakeBackend()
    mockState.backend = () => legacy
    const store = makeStore(vault([entry('a', { label: 'A' })]))
    const { o } = makeOverrides()
    await createCloudSyncRunnerForStore(store as never, adapter, o).run('auto')
    expect(legacy.putCount).toBeGreaterThanOrEqual(1)
    expect(legacy.store.has('totp-backup.totpbackup')).toBe(true)
    expect(await adapter.get('cloudSyncState')).toContain('"s1"')
    expect(await adapter.get('cloudSyncStateV2')).toBeNull()
    expect(o.recordStatus).toHaveBeenCalledWith(true, 's1: 已上传', [])
  })

  it('锁定态零网络：锁定/无口令时 host runner 不读源、不调租约/store 工厂、不建 backend，仅记跳过态', async () => {
    const adapter = await seededAdapter([src('s1')], 'dev-a')
    const makeSyncLease = vi.fn(() => new MemorySyncLease())
    const makeSyncStore = vi.fn(() => fakeSyncStore())
    const { o } = makeOverrides({ makeSyncLease, makeSyncStore })
    const lockedStore = makeStore(vault([entry('a')]), { locked: ref(true) })
    const adapterGet = vi.spyOn(adapter, 'get')
    await createCloudSyncRunnerForStore(lockedStore as never, adapter, o).run('auto')
    expect(adapterGet).not.toHaveBeenCalled() // 锁定态零本地存储读取/零网络
    adapterGet.mockRestore()
    expect(makeSyncLease).not.toHaveBeenCalled()
    expect(makeSyncStore).not.toHaveBeenCalled()
    expect(createCloudBackend).not.toHaveBeenCalled()
    expect(o.recordStatus).toHaveBeenCalledWith(null, '库已锁定', [])
    expect(await adapter.get('cloudSyncStateV2')).toBeNull()
    // 无口令同口径
    const noSecretStore = makeStore(vault([entry('a')]), { backupSecret: ref<string | null>(null) })
    const { o: o2 } = makeOverrides({ makeSyncLease, makeSyncStore })
    await createCloudSyncRunnerForStore(noSecretStore as never, adapter, o2).run('auto')
    expect(makeSyncLease).not.toHaveBeenCalled()
    expect(makeSyncStore).not.toHaveBeenCalled()
    expect(createCloudBackend).not.toHaveBeenCalled()
    expect(o2.recordStatus).toHaveBeenCalledWith(null, '未设置备份口令', [])
  })

  it('makeSyncLease 返回 null（宿主缺锁 API）→ 回退旧路径；缺省 makeSyncStore 走 core createSyncStore', async () => {
    const adapter = await seededAdapter([src('s1')], 'dev-a')
    const legacy = fakeBackend()
    mockState.backend = () => legacy
    const store = makeStore(vault([entry('a', { label: 'A' })]))
    const { o } = makeOverrides({ makeSyncLease: () => null })
    await createCloudSyncRunnerForStore(store as never, adapter, o).run('auto')
    expect(legacy.putCount).toBeGreaterThanOrEqual(1)
    expect(await adapter.get('cloudSyncStateV2')).toBeNull()
  })

  it('runVersionedManual/isVersionedPrimarySource 经 host 装配暴露：eligible 走 v2；缺租约返回 null/false 零旧写', async () => {
    const adapter = await seededAdapter([src('s1')], 'dev-a')
    const shared = fakeSyncStore()
    const makeSyncLease = vi.fn(() => new MemorySyncLease())
    const { o } = makeOverrides({ makeSyncStore: () => shared, makeSyncLease })
    const store = makeStore(vault([entry('a', { label: 'A' })]))
    const runner = createCloudSyncRunnerForStore(store as never, adapter, o)
    await expect(runner.isVersionedPrimarySource('s1')).resolves.toBe(true)
    await expect(runner.runVersionedManual()).resolves.toEqual({ ok: true })
    expect(makeSyncLease).toHaveBeenCalledWith('s1')
    expect(shared.puts).toBeGreaterThanOrEqual(2)
    expect(shared.map.has('refs/dev-a.json')).toBe(true)
    expect(await adapter.get('cloudSyncState')).toBeNull() // 旧 SourceSyncState 不写
    expect(await adapter.get('cloudSyncStateV2')).toContain('"s1"')
    // 缺租约（宿主锁 API 不可用）：入口返回 null、判定 false，不产生旧对象写入（交回调用方旧流程）
    const legacy = fakeBackend()
    mockState.backend = () => legacy
    const adapter2 = await seededAdapter([src('s1')], 'dev-a')
    const { o: o2 } = makeOverrides({ makeSyncLease: () => null })
    const runner2 = createCloudSyncRunnerForStore(makeStore(vault([entry('a', { label: 'A' })])) as never, adapter2, o2)
    await expect(runner2.isVersionedPrimarySource('s1')).resolves.toBe(false)
    await expect(runner2.runVersionedManual()).resolves.toBeNull()
    expect(legacy.putCount).toBe(0)
  })

  it('host 装配下 v2 两设备同字段冲突：onVersionedConflicts 收 open ConflictRecord，onConflicts=legacy+v2 open', async () => {
    const shared = fakeSyncStore()
    const contentHash = new Map<string, string>()
    const mk = async (id: string, creds: Record<string, CloudCred>, sources: BackupSource[], initialVault: string) => {
      const adapter = await seededAdapter(sources, id)
      const store = makeStore(initialVault, { credsCache: ref(creds) })
      const onVersionedConflicts = vi.fn()
      const onConflicts = vi.fn()
      const recordStatus = vi.fn()
      const { o } = makeOverrides({
        makeSyncStore: () => shared,
        makeSyncLease: () => new MemorySyncLease(),
        onVersionedConflicts,
        onConflicts,
        recordStatus,
        contentHash: {
          load: async () => contentHash.get('h') ?? null,
          save: async (h: string | null) => {
            if (h === null) contentHash.delete('h')
            else contentHash.set('h', h)
          },
        },
      })
      const runner = createCloudSyncRunnerForStore(store as never, adapter, o)
      return { runner, store, adapter, onVersionedConflicts, onConflicts, recordStatus }
    }
    const VA = vault([entry('a', { label: 'A', updatedAt: 1 })])
    const devA = await mk('dev-a', { s1: WEBDAV_CRED }, [src('s1')], VA)
    await devA.runner.run('auto') // A 首推
    const devB = await mk('dev-b', { s1: { ...WEBDAV_CRED } }, [src('s1')], VA)
    await devB.runner.run('pull') // B 快进到 A 的修订作基线
    devB.store.vault = JSON.parse(vault([entry('a', { label: 'B-change', updatedAt: 1 })]))
    await devB.runner.run('auto') // B 提交子修订
    devA.store.vault = JSON.parse(vault([entry('a', { label: 'A-change', updatedAt: 1 })]))
    await devA.runner.run('auto') // A 分叉合并 → 字段冲突
    expect(devA.onVersionedConflicts).toHaveBeenCalledTimes(2) // 首轮 [] + 合并轮 open 记录
    expect(devA.onVersionedConflicts.mock.calls.at(-1)![1]).toBe('s1') // primary 源 id 随回调传递（账本隔离）
    const records = devA.onVersionedConflicts.mock.calls.at(-1)![0] as ConflictRecord[]
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ targetId: 'a', field: 'label', resolved: false })
    // 账本镜像：按 primary 源整体替换 open 记录；onConflicts 以账本计数（legacy 0 + v2 1，无双计）
    expect(devA.store.addVersionedConflictsOp).toHaveBeenLastCalledWith('s1', records)
    expect(devA.store.versionedConflicts.value).toHaveLength(1)
    expect(devA.store.versionedConflicts.value[0]!.sourceId).toBe('s1')
    expect(devA.store.versionedConflictCount.value).toBe(1)
    expect(devA.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已合并', [])
    expect(devA.onConflicts).toHaveBeenLastCalledWith(1) // legacy conflictCount 0 + 账本 v2 open 1
    expect(devA.store.addMergeConflictsOp).not.toHaveBeenCalled()
  })
})
