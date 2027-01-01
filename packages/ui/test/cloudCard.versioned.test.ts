/**
 * CloudCard 手动同步 / 重置与版本化同步接线（Task 14 评审 Critical 1）：
 * - eligible v2 primary：CloudCard.onSync 优先经 CloudPlatform.runVersionedManualSync（同一 runner 实例）→
 *   只写 SyncStore refs/revisions，旧单对象/旧 SourceSyncState 不动，不弹合并确认，不经 syncMultipleTargets；
 * - ineligible（入口返回 null）：保持既有卡内旧流程（preview + apply syncMultipleTargets）；
 * - 旧式重置对 eligible v2 primary 拒绝（不 pushEnvelope 覆盖旧对象、不写旧 rev 基线）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { ref } from 'vue'
import type { VueWrapper } from '@vue/test-utils'

vi.mock('@totp/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@totp/core')>()
  return { ...actual, syncMultipleTargets: vi.fn(), pushEnvelope: vi.fn(actual.pushEnvelope) }
})
vi.mock('../src/components/cloudSyncBridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/cloudSyncBridge')>()
  return { ...actual, requestMergeConfirm: vi.fn(async () => true) }
})

import {
  MemorySyncLease, emptyVersionedSyncState, pushEnvelope, syncMultipleTargets,
  type BackupSource, type CloudBackend, type CloudCred, type SourceSyncState, type SyncStore,
  type VersionedSyncState,
} from '@totp/core'
import { requestMergeConfirm } from '../src/components/cloudSyncBridge'
import { createCloudSyncRunner, type CloudRunnerDeps } from '../src/components/cloudRunner'
import CloudCard from '../src/components/CloudCard.vue'
import { createTestI18n } from './helpers/i18n'
import type { CloudPlatform } from '../src/components/cloudPlatform'

const mockedSync = vi.mocked(syncMultipleTargets)
const mockedPush = vi.mocked(pushEnvelope)

const PW = 'pw'
const testT = createTestI18n().global.t
const t = (key: string, params: Record<string, unknown> = {}): string => testT(key, params)

const entry = (uuid: string, over: Record<string, unknown> = {}) => ({
  uuid, type: 'totp', issuer: 'I', label: uuid, secret: 'JBSWY3DPEHPK3PXP',
  algorithm: 'SHA1', digits: 6, period: 30, tagIds: [], order: 0, createdAt: 1, updatedAt: 1, ...over,
})
const VA = JSON.stringify({ version: 2, entries: [entry('a', { label: 'A' })], tags: [], updatedAt: 1 })

const WEBDAV_CRED: CloudCred = { backend: 'webdav', serverUrl: 'https://dav', username: 'u', password: 'p' }
const SOURCE: BackupSource = {
  id: 's1', kind: 'webdav', name: 'WebDAV', retention: { type: 'overwrite' }, enabled: true, role: 'primary',
}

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
}
function fakeSyncStore(): FakeSyncStore {
  const map = new Map<string, Uint8Array>()
  const s: FakeSyncStore = {
    map,
    puts: 0,
    async list(prefix) {
      return [...map.keys()].filter((k) => k.startsWith(prefix)).sort()
    },
    async get(key) {
      const bytes = map.get(key)
      return bytes === undefined ? null : new Uint8Array(bytes) // jsdom realm 视图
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

/** 真实 runner deps 替身（fake SyncStore/租约/旧后端），经平台入口驱动 CloudCard */
function makeRunner(over: Partial<CloudRunnerDeps> & {
  store?: SyncStore
  states?: ReturnType<typeof versionedStateBag>
  legacy?: ReturnType<typeof fakeBackend>
} = {}) {
  const { store = fakeSyncStore(), states = versionedStateBag(), legacy = fakeBackend(), ...rest } = over
  const loadSyncState = vi.fn(async (_id: string): Promise<SourceSyncState> => ({ lastKnownRemoteRev: null, baseSnapshot: null }))
  const saveSyncState = vi.fn(async (_id: string, _st: SourceSyncState) => {})
  const persistAdopted = vi.fn(async (_json: string) => {})
  const recordStatus = vi.fn()
  const deps: CloudRunnerDeps = {
    isLocked: () => false,
    getSecret: () => PW,
    getVaultJson: () => VA,
    loadSources: async () => [{ source: SOURCE, cred: WEBDAV_CRED }],
    loadSyncState,
    saveSyncState,
    deviceId: async () => 'dev-a',
    loadContentHash: async () => null,
    saveContentHash: async () => {},
    makeBackend: () => legacy,
    persistAdopted,
    kdfProfile: () => 'fast',
    recordStatus,
    t,
    makeSyncStore: () => store,
    makeSyncLease: () => new MemorySyncLease(),
    loadVersionedState: states.load,
    saveVersionedState: states.save,
    onVersionedConflicts: vi.fn(),
    ...rest,
  }
  return { runner: createCloudSyncRunner(deps), deps, store: store as FakeSyncStore, states, legacy, loadSyncState, saveSyncState, persistAdopted, recordStatus }
}

function makePlatform(over: Partial<CloudPlatform> = {}): CloudPlatform {
  return {
    loadSources: vi.fn(async () => [SOURCE]),
    saveSources: vi.fn(async () => {}),
    saveCred: vi.fn(async () => {}),
    removeCred: vi.fn(async () => {}),
    creds: { [SOURCE.id]: WEBDAV_CRED },
    readVaultJson: () => VA,
    persistDownloaded: vi.fn(async () => {}),
    loadSourceState: vi.fn(async () => ({ lastKnownRemoteRev: null, baseSnapshot: null })),
    saveSourceState: vi.fn(async () => {}),
    deviceId: vi.fn(async () => 'dev-a'),
    autoPrefs: { get: () => ({ onChange: false, onInterval: false, intervalMinutes: 60 }), set: () => {} },
    loadAutoStatus: vi.fn(async () => null),
    ...over,
  }
}

async function mountCard(p: CloudPlatform, sessionSecret: string | null = PW): Promise<VueWrapper> {
  const w = mount(CloudCard, { global: { plugins: [createTestI18n()] }, props: { platform: p, sessionSecret } })
  await flushPromises()
  return w
}

async function clickSync(w: VueWrapper): Promise<void> {
  await w.find('button.cloud-sync').trigger('click')
  await flushPromises()
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('CloudCard 版本化手动同步入口（Critical 1）', () => {
  it('eligible v2：经平台入口走同一 runner manual 轮 → 只写 refs/revisions，旧对象/旧 SourceSyncState 不动，不弹确认', async () => {
    const r = makeRunner()
    const onManualSynced = vi.fn()
    const p = makePlatform({
      runVersionedManualSync: vi.fn((pairs) => r.runner.runVersionedManual(pairs)),
      isVersionedPrimarySource: vi.fn((id: string) => r.runner.isVersionedPrimarySource(id)),
      onManualSynced,
      loadAutoStatus: vi.fn(async () => 's1: 已上传'),
    })
    const w = await mountCard(p)
    await clickSync(w)
    // 真实 v2 加密上传含异步 KDF：waitFor 等到同步完成
    await vi.waitFor(() => expect(r.store.puts).toBeGreaterThanOrEqual(2))
    await flushPromises()
    // 卡内当前 pairs（源+有效凭据草稿）经平台入口传入 runner
    expect(p.runVersionedManualSync).toHaveBeenCalledWith([
      expect.objectContaining({ source: expect.objectContaining({ id: 's1', role: 'primary' }), cred: WEBDAV_CRED }),
    ])
    // 不再走卡内旧 syncMultipleTargets（含 preview/confirm/apply）
    expect(mockedSync).not.toHaveBeenCalled()
    expect(requestMergeConfirm).not.toHaveBeenCalled()
    expect(w.find('.confirm-row').exists()).toBe(false)
    // v2 只写 refs/revisions 命名空间；旧单对象零写、旧 SourceSyncState 不读不写
    expect(r.store.puts).toBeGreaterThanOrEqual(2)
    expect(r.store.map.has('refs/dev-a.json')).toBe(true)
    expect([...r.store.map.keys()].some((k) => k.startsWith('revisions/'))).toBe(true)
    expect(r.legacy.putCount).toBe(0)
    expect(r.loadSyncState).not.toHaveBeenCalled()
    expect(r.saveSyncState).not.toHaveBeenCalled()
    expect(r.states.map.get('s1')?.localHead).toBeTruthy()
    expect(r.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已上传')
    // 平台入口被调用且成功后触发 onManualSynced（extension 凭据失效恢复闭环）
    expect(p.runVersionedManualSync).toHaveBeenCalledTimes(1)
    expect(onManualSynced).toHaveBeenCalledTimes(1)
  })

  it('ineligible（入口返回 null）：保持既有卡内旧流程（preview + apply syncMultipleTargets）', async () => {
    mockedSync.mockResolvedValue({
      results: [{ key: 's1', outcome: { action: 'uploaded', remoteRev: null, newRev: 1 } }],
      finalVaultJson: VA,
      adopted: false,
      conflicts: [],
      states: { s1: { lastKnownRemoteRev: 1, baseSnapshot: VA } },
    })
    const r = makeRunner({ makeSyncLease: () => null })
    const p = makePlatform({
      runVersionedManualSync: vi.fn(() => r.runner.runVersionedManual()),
      isVersionedPrimarySource: vi.fn((id: string) => r.runner.isVersionedPrimarySource(id)),
    })
    const w = await mountCard(p)
    await clickSync(w)
    await vi.waitFor(() => expect(mockedSync).toHaveBeenCalledTimes(2)) // preview 只读 + apply（入口返回 null 后回退旧流程）
    expect(p.runVersionedManualSync).toHaveBeenCalledTimes(1)
    expect(mockedSync.mock.calls[0]![0].mode).toBe('preview')
    expect(mockedSync.mock.calls[1]![0].mode).toBe('apply')
    expect(requestMergeConfirm).not.toHaveBeenCalled()
    expect(r.store.puts).toBe(0) // 未写 v2 命名空间
    expect(r.legacy.putCount).toBe(0)
    expect(p.loadSourceState).toHaveBeenCalledWith('s1')
    expect(p.saveSourceState).toHaveBeenCalledWith('s1', { lastKnownRemoteRev: 1, baseSnapshot: VA })
  })

  it('旧式重置对 eligible v2 primary 拒绝：不 pushEnvelope 覆盖旧对象、不写旧 rev 基线', async () => {
    // 先经旧流程（入口返回 null）制造口令不匹配状态 → 出现重置救济按钮
    const PW_MISMATCH = '云端备份口令不匹配，无法合并——请确认口令或手动下载处理'
    mockedSync.mockResolvedValue({
      results: [{ key: 's1', outcome: null, error: PW_MISMATCH }],
      finalVaultJson: VA,
      adopted: false,
      conflicts: [],
      states: {},
    })
    mockedPush.mockClear()
    const p = makePlatform({
      loadSources: vi.fn(async () => [SOURCE]),
      runVersionedManualSync: vi.fn(async () => null),
      isVersionedPrimarySource: vi.fn(async () => true),
    })
    const w = await mountCard(p)
    await clickSync(w)
    await vi.waitFor(() => expect(w.find('button.cloud-reset').exists()).toBe(true))
    await w.find('button.cloud-reset').trigger('click')
    await w.findAll('button').find((b) => b.text() === '确认重置')!.trigger('click')
    await vi.waitFor(() => expect(w.text()).toContain('不能用旧方式重置云端'))
    await flushPromises()
    expect(p.isVersionedPrimarySource).toHaveBeenCalledWith('s1')
    expect(mockedPush).not.toHaveBeenCalled() // 不写旧单对象
    expect(p.saveSourceState).not.toHaveBeenCalled() // 不写旧 SourceSyncState
    expect(w.text()).toContain('不能用旧方式重置云端')
    expect(w.find('.reset-confirm-row').exists()).toBe(false) // 拒绝后关闭确认行
  })
})


describe('CloudCard v2 手动入口草稿与轮转（复审 Important 1 / Low 3 / Minor 1）', () => {
  it('凭据草稿未保存点同步：v2 使用卡内草稿凭据（不回读旧盘上凭据）', async () => {
    const legacy = fakeBackend()
    const store = fakeSyncStore()
    const states = versionedStateBag()
    const makeBackend = vi.fn(() => legacy)
    const makeSyncStore = vi.fn(() => store)
    const r = makeRunner({ store, states, legacy, makeBackend, makeSyncStore })
    const p = makePlatform({
      runVersionedManualSync: vi.fn((pairs) => r.runner.runVersionedManual(pairs)),
      isVersionedPrimarySource: vi.fn((id: string) => r.runner.isVersionedPrimarySource(id)),
      creds: { s1: WEBDAV_CRED },
      loadSources: vi.fn(async () => [SOURCE]),
    })
    const w = await mountCard(p)
    // 展开配置修改密码草稿（不点保存凭据）
    await w.find('button.target-toggle').trigger('click')
    await w.find('input[placeholder="应用密码"]').setValue('draft-pw')
    await clickSync(w)
    await vi.waitFor(() => expect(store.puts).toBeGreaterThanOrEqual(2))
    await flushPromises()
    expect(makeSyncStore).toHaveBeenCalledWith(expect.objectContaining({ backend: 'webdav', password: 'draft-pw' }), 's1')
    expect(makeBackend).toHaveBeenCalledWith(expect.objectContaining({ backend: 'webdav', password: 'draft-pw' }), 's1')
    expect(r.recordStatus).toHaveBeenLastCalledWith(true, 's1: 已上传')
  })

  it('禁用/改 retention 草稿未保存：v2 入口收到草稿 pairs（禁用源剔除、keep 保留原样传入）', async () => {
    const S2: BackupSource = { ...SOURCE, id: 's2', name: 'Backup2', role: 'replica' }
    const C2: CloudCred = { ...WEBDAV_CRED, objectPath: 's2.totpbackup' }
    const captured: Array<Array<{ source: BackupSource; cred: CloudCred }>> = []
    const p = makePlatform({
      loadSources: vi.fn(async () => [{ ...SOURCE }, { ...S2 }]),
      creds: { s1: WEBDAV_CRED, s2: C2 },
      runVersionedManualSync: vi.fn(async (pairs) => {
        captured.push(pairs ?? [])
        return { ok: true }
      }),
      isVersionedPrimarySource: vi.fn(async () => true),
    })
    const w = await mountCard(p)
    // 禁用 s2 草稿（不保存）
    await w.find('input[aria-label="Backup2启用"]').setValue(false)
    // 展开 s1 并把保留策略改为 keep（不保存）
    await w.findAll('button.target-toggle')[0]!.trigger('click')
    const retRow = w.findAll('.md-seg__item').find((b) => b.text() === '保留最近')
    expect(retRow).toBeDefined()
    await retRow!.trigger('click')
    await clickSync(w)
    await vi.waitFor(() => expect(captured.length).toBe(1))
    expect(captured[0]).toHaveLength(1) // 禁用源不入 pairs
    expect(captured[0]![0]!.source.id).toBe('s1')
    expect(captured[0]![0]!.source.retention).toEqual({ type: 'keep', n: 3 })
    expect(captured[0]![0]!.source.enabled).toBe(true)
  })

  it('改 role 草稿未保存：选举 s2 为 primary 后 v2 入口 pairs 以 s2 为 primary、s1 为 replica', async () => {
    const S2: BackupSource = { ...SOURCE, id: 's2', name: 'Backup2', role: 'replica' }
    const C2: CloudCred = { ...WEBDAV_CRED, objectPath: 's2.totpbackup' }
    const captured: Array<Array<{ source: BackupSource; cred: CloudCred }>> = []
    const p = makePlatform({
      loadSources: vi.fn(async () => [{ ...SOURCE }, { ...S2 }]),
      creds: { s1: WEBDAV_CRED, s2: C2 },
      runVersionedManualSync: vi.fn(async (pairs) => {
        captured.push(pairs ?? [])
        return { ok: true }
      }),
      isVersionedPrimarySource: vi.fn(async () => true),
    })
    const w = await mountCard(p)
    // 第二个源的 role 选择「主」→ 内存中 s2 置首为 primary、s1 降 replica（未保存）
    const s2Role = w.findAll('.target-role')[1]!
    await s2Role.findAll('.md-seg__item').find((b) => b.text() === '主')!.trigger('click')
    await clickSync(w)
    await vi.waitFor(() => expect(captured.length).toBe(1))
    expect(captured[0]!.map((x) => [x.source.id, x.source.role])).toEqual([
      ['s2', 'primary'],
      ['s1', 'replica'],
    ])
    expect(captured[0]![0]!.cred).toEqual(C2)
  })

  it('轮转凭据合并进草稿：v2 同步后 credsCache 轮转更新，保存凭据不覆盖轮转字段且保留其它未保存编辑', async () => {
    const GDRIVE_SOURCE: BackupSource = {
      id: 's1', kind: 'gdrive', name: 'GDrive', retention: { type: 'overwrite' }, enabled: true, role: 'primary',
    }
    const OLD_CRED: CloudCred = {
      backend: 'gdrive', accessToken: 'old-token', fileId: 'f-old',
      oauth: { clientId: 'cid', clientSecret: 'sec', refreshToken: 'rt-old' },
    }
    const ROTATED: CloudCred = {
      backend: 'gdrive', accessToken: 'new-token', fileId: 'f-new',
      oauth: { clientId: 'cid', clientSecret: 'sec', refreshToken: 'rt-new' },
    }
    const credsRef = ref<Record<string, CloudCred>>({ s1: { ...OLD_CRED } })
    const p = makePlatform({
      loadSources: vi.fn(async () => [GDRIVE_SOURCE]),
      creds: {},
      runVersionedManualSync: vi.fn(async () => {
        // 模拟 v2 同步期间 OAuth 刷新轮转/回存 → credsCache 变化
        credsRef.value = { s1: ROTATED }
        return { ok: true }
      }),
      isVersionedPrimarySource: vi.fn(async () => true),
    })
    Object.defineProperty(p, 'creds', { get: () => credsRef.value, enumerable: true, configurable: true })
    const w = await mountCard(p)
    // 未保存的其它草稿编辑：objectPath
    await w.find('button.target-toggle').trigger('click')
    await w.find('input[aria-label="目标文件路径"]').setValue('custom/g.totpbackup')
    await clickSync(w)
    await vi.waitFor(() => expect(p.runVersionedManualSync).toHaveBeenCalled())
    await flushPromises()
    await w.find('button.creds-save').trigger('click')
    await flushPromises()
    expect(p.saveCred).toHaveBeenCalledWith('s1', expect.objectContaining({
      backend: 'gdrive',
      accessToken: 'new-token',
      fileId: 'f-new',
      oauth: expect.objectContaining({ refreshToken: 'rt-new' }),
      objectPath: 'custom/g.totpbackup',
    }))
  })

  it('v2 手动入口 ok=false 卡内反馈：busy 提示可重试、failed 显示错误摘要（无摘要用通用失败文案）', async () => {
    // busy（另一上下文正在同步）
    {
      const onManualSynced = vi.fn()
      const p = makePlatform({
        loadSources: vi.fn(async () => [SOURCE]),
        runVersionedManualSync: vi.fn(async () => ({ ok: false, reason: 'busy' as const })),
        onManualSynced,
      })
      const w = await mountCard(p)
      await clickSync(w)
      await vi.waitFor(() => expect(w.text()).toContain('另一上下文正在同步，请稍后重试'))
      expect(w.find('.hint').exists()).toBe(true)
      expect(onManualSynced).not.toHaveBeenCalled()
    }
    // failed + detail：复用 legacy「失败：{message}」文案
    {
      const p = makePlatform({
        loadSources: vi.fn(async () => [SOURCE]),
        runVersionedManualSync: vi.fn(async () => ({ ok: false, reason: 'failed' as const, detail: 'boom error detail' })),
      })
      const w = await mountCard(p)
      await clickSync(w)
      await vi.waitFor(() => expect(w.text()).toContain('失败：boom error detail'))
      expect(w.find('.err').exists()).toBe(true)
    }
    // failed 无 detail：通用失败文案
    {
      const p = makePlatform({
        loadSources: vi.fn(async () => [SOURCE]),
        runVersionedManualSync: vi.fn(async () => ({ ok: false, reason: 'failed' as const })),
      })
      const w = await mountCard(p)
      await clickSync(w)
      await vi.waitFor(() => expect(w.text()).toContain('同步失败'))
    }
  })

  it('Low 3：v2 入口凭据失效被 host authFailureThrows 抛错后，CloudCard 仍刷新自动状态行', async () => {
    const loadAutoStatus = vi.fn(async () => 's1: 失败（HTTP 401）')
    const p = makePlatform({
      loadSources: vi.fn(async () => [SOURCE]),
      runVersionedManualSync: vi.fn(async () => {
        throw new Error('WebDAV 请求失败（HTTP 401）')
      }),
      loadAutoStatus,
    })
    const w = await mountCard(p)
    loadAutoStatus.mockClear()
    await clickSync(w)
    await vi.waitFor(() => expect(w.text()).toContain('WebDAV 请求失败（HTTP 401）'))
    await flushPromises()
    expect(loadAutoStatus).toHaveBeenCalled() // 抛错后补刷新（runner 已写失败摘要）
    expect(w.text()).toContain('s1: 失败（HTTP 401）')
  })

  it('Minor 1：租约不可用降级态（isVersionedPrimarySource=false）→ 旧式重置闭环可用', async () => {
    const PW_MISMATCH = '云端备份口令不匹配，无法合并——请确认口令或手动下载处理'
    mockedSync.mockResolvedValue({
      results: [{ key: 's1', outcome: null, error: PW_MISMATCH }],
      finalVaultJson: VA,
      adopted: false,
      conflicts: [],
      states: {},
    })
    mockedPush.mockResolvedValue({ hash: 'rh1', envelopeJson: '{"enc":1}' })
    mockedPush.mockClear()
    const p = makePlatform({
      loadSources: vi.fn(async () => [SOURCE]),
      runVersionedManualSync: vi.fn(async () => null), // 降级态：入口交回旧流程
      isVersionedPrimarySource: vi.fn(async () => false),
    })
    const w = await mountCard(p)
    await clickSync(w)
    await vi.waitFor(() => expect(w.find('button.cloud-reset').exists()).toBe(true))
    await w.find('button.cloud-reset').trigger('click')
    await w.findAll('button').find((b) => b.text() === '确认重置')!.trigger('click')
    await vi.waitFor(() => expect(mockedPush).toHaveBeenCalledTimes(1))
    await flushPromises()
    expect(p.saveSourceState).toHaveBeenLastCalledWith('s1', expect.objectContaining({ lastKnownRemoteRev: 1 }))
    expect(w.text()).toContain('已重置')
  })
})
