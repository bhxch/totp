// packages/ui/test/versionedConflicts.test.ts
// Task 15：v2 冲突账本（store/conflictLedger 扩展）+ 宿主 runner 镜像/解决器（真实 VueStore 加密落盘）
// + CloudCard/SyncPage 合计计数与双列表渲染（legacy + v2 不双计）。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { computed, ref } from 'vue'
import {
  VERSIONED_CONFLICTS_KEY, MemorySyncLease, createMemoryStorage, isDirty, loadVersionedSyncState,
  saveSources,
  type BackupSource, type CloudBackend, type CloudCred, type ConflictRecord, type EntryConflict,
  type OtpEntry, type SyncLease, type SyncStore, type VersionedConflictEntry, type Vault,
} from '@totp/core'
import CloudCard from '../src/components/CloudCard.vue'
import MergeConflictList from '../src/components/MergeConflictList.vue'
import VersionedConflictList from '../src/components/VersionedConflictList.vue'
import SyncPage from '../src/pages/SyncPage.vue'
import { createCloudSyncRunnerForStore, type CloudRunnerOverrides } from '../src/host/cloudRunner'
import { createRevSeal } from '../src/host/revSeal'
import { createVueStore, type VueStore } from '../src/store'
import { createTestI18n } from './helpers/i18n'
import type { CloudPlatform } from '../src/components/cloudPlatform'

const PW = 'masterpw'
const testT = createTestI18n().global.t
const t = (key: string, params: Record<string, unknown> = {}): string => testT(key, params)

const otpEntry = (uuid: string, over: Record<string, unknown> = {}): OtpEntry => ({
  uuid, type: 'totp', issuer: 'GitHub', label: uuid, secret: 'JBSWY3DPEHPK3PXP',
  algorithm: 'SHA1', digits: 6, period: 30, tagIds: [], order: 0, createdAt: 1, updatedAt: 1, ...over,
}) as OtpEntry

const vRecord = (id: string, over: Partial<ConflictRecord> = {}): ConflictRecord => ({
  id, kind: 'entry', targetId: 'e1', field: 'label', base: 'base',
  sides: [
    { value: 'SECRET-A', stamp: { logicalTime: 1, deviceId: 'dev-a' } },
    { value: 'SECRET-B', stamp: { logicalTime: 2, deviceId: 'dev-b' } },
  ],
  winner: 1, resolved: false, resolvedStamp: null, ...over,
})

const legacyConflict = (entryId: string): EntryConflict => ({
  entryId, issuer: 'GitHub', label: 'me@example.com',
  ours: otpEntry(entryId, { label: 'ours' }),
  theirs: otpEntry(entryId, { label: 'theirs' }),
  base: otpEntry(entryId, { label: 'base' }),
})

async function unlockedStore(opts: { onConflictCountChanged?: (count: number) => void } = {}) {
  const adapter = createMemoryStorage()
  const s = createVueStore(adapter, opts)
  await s.initStore()
  await s.enableEncryption(PW)
  return { adapter, s }
}

describe('store v2 冲突账本（conflictLedger 扩展）', () => {
  it('addVersionedConflictsOp 按源替换并 DEK 密封落盘；lock 清空、unlock 重装载保留 sourceId', async () => {
    const { adapter, s } = await unlockedStore()
    await s.addVersionedConflictsOp('s1', [vRecord('c1'), vRecord('c2')])
    expect(s.conflictCount.value).toBe(0) // legacy 计数不受 v2 镜像影响
    expect(s.versionedConflictCount.value).toBe(2)
    expect(s.versionedConflicts.value.map((e) => [e.sourceId, e.record.id])).toEqual([['s1', 'c1'], ['s1', 'c2']])
    const raw = (await adapter.get(VERSIONED_CONFLICTS_KEY))!
    expect(raw).not.toContain('SECRET-A') // 侧值秘密不落明文
    expect(raw).not.toContain('"sourceId"')
    s.lock()
    expect(s.versionedConflicts.value).toEqual([])
    expect(s.versionedConflictCount.value).toBe(0)
    await s.unlock(PW)
    expect(s.versionedConflictCount.value).toBe(2)
    expect(s.versionedConflicts.value[0]!.sourceId).toBe('s1')
    expect(s.versionedConflicts.value[0]!.record.id).toBe('c1')
  })

  it('多源隔离：同源整体替换（旧 open/absent 消失），空数组清空该源，不影响其它源', async () => {
    const { s } = await unlockedStore()
    await s.addVersionedConflictsOp('s1', [vRecord('c1')])
    await s.addVersionedConflictsOp('s2', [vRecord('c2')])
    await s.addVersionedConflictsOp('s1', [vRecord('c3')])
    expect(s.versionedConflicts.value.map((e) => `${e.sourceId}:${e.record.id}`)).toEqual(['s1:c3', 's2:c2'])
    await s.addVersionedConflictsOp('s1', [])
    expect(s.versionedConflicts.value.map((e) => `${e.sourceId}:${e.record.id}`)).toEqual(['s2:c2'])
    expect(s.versionedConflictCount.value).toBe(1)
    // 落盘同步：解锁重载仍是清空后的镜像
    s.lock()
    await s.unlock(PW)
    expect(s.versionedConflicts.value.map((e) => `${e.sourceId}:${e.record.id}`)).toEqual(['s2:c2'])
  })

  it('已裁决记录计入镜像但不计入 open 计数；不存在/已裁决 id 裁决抛版本化冲突不存在；未注册解决器抛错', async () => {
    const { s } = await unlockedStore()
    await s.addVersionedConflictsOp('s1', [
      vRecord('c-res', { resolved: true, resolvedStamp: { logicalTime: 3, deviceId: 'dev-a' } }),
      vRecord('c-open'),
    ])
    expect(s.versionedConflicts.value).toHaveLength(2)
    expect(s.versionedConflictCount.value).toBe(1)
    await expect(s.resolveVersionedConflictOp('c-res', 0)).rejects.toThrow('版本化冲突不存在')
    await expect(s.resolveVersionedConflictOp('missing', 0)).rejects.toThrow('版本化冲突不存在')
    await expect(s.resolveVersionedConflictOp('c-open', 0)).rejects.toThrow('版本化冲突解决器未注册')
  })

  it('resolveVersionedConflictOp：注入解决器收 (id,pick,sourceId)，成功移除镜像条目并落盘，失败保留条目', async () => {
    const counts: number[] = []
    const { s } = await unlockedStore({ onConflictCountChanged: (n) => counts.push(n) })
    await s.addMergeConflictsOp([legacyConflict('e1')])
    await s.addVersionedConflictsOp('s1', [vRecord('c1'), vRecord('c2')])
    // 同冲突 id 不同源：仅移除被裁决策源对应条目
    await s.addVersionedConflictsOp('s2', [vRecord('c1')])
    const resolver = vi.fn(async () => {})
    s.setVersionedConflictResolver(resolver)
    await s.resolveVersionedConflictOp('c1', 1)
    expect(resolver).toHaveBeenCalledWith('c1', 1, 's1')
    expect(s.versionedConflicts.value.map((e) => `${e.sourceId}:${e.record.id}`)).toEqual(['s1:c2', 's2:c1'])
    expect(s.versionedConflictCount.value).toBe(2)
    expect(counts).toEqual([3]) // legacy 1 + v2 open 2（裁决后合计，与 runner onConflicts 同口径）
    // 落盘同步：解锁重载仍无被裁决条目
    s.lock()
    await s.unlock(PW)
    expect(s.versionedConflicts.value.map((e) => `${e.sourceId}:${e.record.id}`)).toEqual(['s1:c2', 's2:c1'])
    // 解决器失败：条目保留可重试
    const failing = vi.fn(async () => {
      throw new Error('boom')
    })
    s.setVersionedConflictResolver(failing)
    await expect(s.resolveVersionedConflictOp('c2', 0)).rejects.toThrow('boom')
    expect(s.versionedConflicts.value.some((e) => e.record.id === 'c2')).toBe(true)
    // 注销解决器
    s.setVersionedConflictResolver(null)
    await expect(s.resolveVersionedConflictOp('c2', 0)).rejects.toThrow('版本化冲突解决器未注册')
  })

  it('legacy 裁决回调合计计数含 v2 open（不双计）', async () => {
    const counts: number[] = []
    const { s } = await unlockedStore({ onConflictCountChanged: (n) => counts.push(n) })
    await s.addMergeConflictsOp([legacyConflict('e1')])
    await s.addVersionedConflictsOp('s1', [vRecord('c1')])
    await s.resolveMergeConflictOp('e1', 'ours')
    expect(s.conflictCount.value).toBe(0)
    expect(s.versionedConflictCount.value).toBe(1)
    expect(counts).toEqual([1])
  })
})

// ---- 宿主 runner 镜像 + 解决器（真实 VueStore + 加密 seal + fake SyncStore）----

const WEBDAV_CRED: CloudCred = { backend: 'webdav', serverUrl: 'https://dav', username: 'u', password: 'p' }
const src = (id: string, over: Partial<BackupSource> = {}): BackupSource => ({
  id, kind: 'webdav', name: id, retention: { type: 'overwrite' }, enabled: true, role: 'primary', ...over,
})

const mockState = vi.hoisted(() => ({ backend: (() => null) as unknown as () => CloudBackend }))
vi.mock('@totp/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@totp/ui')>()
  const { vi: v } = await import('vitest')
  return {
    ...actual,
    createCloudBackend: v.fn((_cred: CloudCred) => mockState.backend!()),
  }
})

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
      return bytes === undefined ? null : new Uint8Array(bytes)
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

function fakeBackend() {
  const store = new Map<string, Uint8Array>()
  return {
    id: 'webdav' as const,
    store,
    putCount: 0,
    async put(path: string, data: Uint8Array) {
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
}

interface Device {
  adapter: ReturnType<typeof createMemoryStorage>
  store: VueStore
  runner: ReturnType<typeof createCloudSyncRunnerForStore>
  onConflicts: ReturnType<typeof vi.fn>
  onVersionedConflicts: ReturnType<typeof vi.fn>
  conflictCounts: number[]
  leaseState: { busy: boolean }
}

async function makeDevice(opts: {
  id: string
  shared: FakeSyncStore
  entries: OtpEntry[]
  contentHash?: Map<string, string>
}): Promise<Device> {
  const adapter = createMemoryStorage()
  await saveSources(adapter, [src('s1')])
  await adapter.set('cloudDeviceId', opts.id)
  const conflictCounts: number[] = []
  const store = createVueStore(adapter, { onConflictCountChanged: (n) => conflictCounts.push(n) })
  await store.initStore()
  for (const e of opts.entries) await store.addEntryOp(e)
  // 明文库 + 会话口令/凭据镜像（免 KDF：密封路径由上方 unlockedStore 生命周期用例覆盖）
  await store.setBackupSecret(PW, false)
  store.settings.backupKdfProfile = 'fast' // 测试提速：v2 修订信封 KDF 用 fast（避免 balanced 派生拖慢 5s 用例超时）
  store.credsCache.value = { s1: WEBDAV_CRED }
  const onConflicts = vi.fn()
  const onVersionedConflicts = vi.fn()
  const recordStatus = vi.fn()
  const contentHash = opts.contentHash ?? new Map<string, string>()
  const leaseState = { busy: false }
  const lease: SyncLease = {
    acquire: async () => (leaseState.busy ? null : { release: async () => {} }),
    isAvailable: () => true,
  }
  const o: CloudRunnerOverrides = {
    t,
    contentHash: {
      load: async () => contentHash.get('h') ?? null,
      save: async (h: string | null) => {
        if (h === null) contentHash.delete('h')
        else contentHash.set('h', h)
      },
    },
    saveConflictBackup: vi.fn(async () => null),
    retentionNote: () => null,
    recordStatus,
    onConflicts,
    onVersionedConflicts,
    makeSyncStore: () => opts.shared,
    makeSyncLease: () => lease,
  }
  const runner = createCloudSyncRunnerForStore(store, adapter, o)
  return { adapter, store, runner, onConflicts, onVersionedConflicts, conflictCounts, leaseState }
}

beforeEach(() => {
  mockState.backend = () => fakeBackend()
})

async function seedConflict() {
  const shared = fakeSyncStore()
  const initial = [otpEntry('a', { label: 'A' })]
  const a = await makeDevice({ id: 'dev-a', shared, entries: initial })
  await a.runner.run('auto')
  expect(a.onVersionedConflicts).toHaveBeenLastCalledWith([], 's1')
  const b = await makeDevice({ id: 'dev-b', shared, entries: initial })
  await b.runner.run('pull')
  await b.store.updateEntryOp('a', { label: 'B-change' })
  await b.runner.run('auto')
  await a.store.updateEntryOp('a', { label: 'A-change' })
  await a.runner.run('auto')
  expect(a.store.versionedConflictCount.value).toBe(1)
  const entry = a.store.versionedConflicts.value[0]!
  expect(entry.sourceId).toBe('s1')
  expect(entry.record).toMatchObject({ kind: 'entry', targetId: 'a', field: 'label', resolved: false })
  return { shared, a, b, conflict: entry.record }
}

describe('host runner v2 冲突镜像与解决器', () => {
  it('冲突入账密封镜像；裁决（改选另一方）更新 vault/workingMeta/账本，下一轮同步提交 resolved 元数据', async () => {
    const { a, conflict } = await seedConflict()
    // 宿主镜像回调：open 记录 + primary 源 id
    const lastCall = a.onVersionedConflicts.mock.calls.at(-1)!
    expect(lastCall[1]).toBe('s1')
    expect(lastCall[0]).toEqual([conflict])
    // 镜像已持久化到 versionedMergeConflicts 键（带 sourceId；密封形态由 store 生命周期用例覆盖）
    const raw = (await a.adapter.get(VERSIONED_CONFLICTS_KEY))!
    const persisted = JSON.parse(raw) as VersionedConflictEntry[]
    expect(persisted).toHaveLength(1)
    expect(persisted[0]!.sourceId).toBe('s1')
    expect(persisted[0]!.record.id).toBe(conflict.id)
    expect(a.onConflicts).toHaveBeenLastCalledWith(1) // legacy 0 + 账本 v2 open 1

    const stateBefore = await loadVersionedSyncState(a.adapter, 's1', createRevSeal(a.store))
    const headLT = stateBefore.headDoc!.logicalTime
    const headId = stateBefore.localHead
    const pick: 0 | 1 = conflict.winner === 0 ? 1 : 0
    const expected = conflict.sides[pick]!.value as string
    expect(expected).not.toBe(a.store.vault.entries.find((e) => e.uuid === 'a')!.label) // 改选另一方确有变化

    await a.store.resolveVersionedConflictOp(conflict.id, pick)
    expect(a.store.versionedConflicts.value).toEqual([])
    expect(a.store.versionedConflictCount.value).toBe(0)
    expect(a.store.vault.entries.find((e) => e.uuid === 'a')!.label).toBe(expected)
    expect(a.conflictCounts).toEqual([0]) // 裁决后即时合计计数（legacy 0 + v2 0）
    const stateAfter = await loadVersionedSyncState(a.adapter, 's1', createRevSeal(a.store))
    const resolved = stateAfter.workingMeta.conflicts.find((c) => c.id === conflict.id)!
    expect(resolved.resolved).toBe(true)
    expect(resolved.resolvedStamp).toEqual({ logicalTime: headLT + 1, deviceId: 'dev-a' })
    expect(stateAfter.localHead).toBe(headId) // 解决只写 workingMeta，不直接换 head
    expect(stateAfter.headDoc!.id).toBe(headId)

    // 下一轮同步：本地脏（vault/meta 相对 head）→ 提交含 resolved 记录的新修订
    await a.runner.run('auto')
    const stateNext = await loadVersionedSyncState(a.adapter, 's1', createRevSeal(a.store))
    expect(stateNext.localHead).not.toBe(headId)
    expect(stateNext.headDoc!.logicalTime).toBe(headLT + 1)
    expect(stateNext.headDoc!.conflicts.find((c) => c.id === conflict.id)!.resolved).toBe(true)
    expect(stateNext.workingMeta.conflicts.find((c) => c.id === conflict.id)!.resolved).toBe(true)
    expect(stateNext.headDoc!.vault.entries.find((e) => e.uuid === 'a')!.label).toBe(expected)
    expect(a.store.versionedConflictCount.value).toBe(0) // 下一轮 open 记录为空 → 账本保持空
    expect(a.onConflicts).toHaveBeenLastCalledWith(0)
    expect(a.onVersionedConflicts).toHaveBeenLastCalledWith([], 's1')
  })

  it('仅确认胜者（pick=winner 无字段值变化）仍为脏，下一轮同步提交 resolved 元数据', async () => {
    const { a, conflict } = await seedConflict()
    const labelBefore = a.store.vault.entries.find((e) => e.uuid === 'a')!.label
    expect(labelBefore).toBe(conflict.sides[conflict.winner]!.value)
    const stateBefore = await loadVersionedSyncState(a.adapter, 's1', createRevSeal(a.store))
    const headId = stateBefore.localHead

    await a.store.resolveVersionedConflictOp(conflict.id, conflict.winner)
    expect(a.store.vault.entries.find((e) => e.uuid === 'a')!.label).toBe(labelBefore) // 字段值未变
    const stateAfter = await loadVersionedSyncState(a.adapter, 's1', createRevSeal(a.store))
    expect(isDirty(stateBefore.headDoc, stateAfter.workingMeta, a.store.vault as Vault)).toBe(true)
    expect(stateAfter.workingMeta.conflicts.find((c) => c.id === conflict.id)!.resolved).toBe(true)

    await a.runner.run('auto')
    const stateNext = await loadVersionedSyncState(a.adapter, 's1', createRevSeal(a.store))
    expect(stateNext.localHead).not.toBe(headId)
    expect(stateNext.headDoc!.conflicts.find((c) => c.id === conflict.id)!.resolved).toBe(true)
    expect(stateNext.headDoc!.vault.entries.find((e) => e.uuid === 'a')!.label).toBe(labelBefore)
    expect(a.store.versionedConflictCount.value).toBe(0)
  })

  it('解决器边界：租约被占用/冲突已不在 state/源不再 active → 明确报错且账本条目保留', async () => {
    const { a, conflict } = await seedConflict()
    // 租约被占用（busy）
    a.leaseState.busy = true
    await expect(a.store.resolveVersionedConflictOp(conflict.id, 0)).rejects.toThrow('另一上下文正在同步，请稍后重试')
    expect(a.store.versionedConflictCount.value).toBe(1)
    a.leaseState.busy = false
    // 账本含 state 中不存在的冲突 id（ghost）：解决器加载 state 后判不存在 → 报错且镜像保留
    const ghost = vRecord('ghost')
    await a.store.addVersionedConflictsOp('s1', [conflict, ghost])
    await expect(a.store.resolveVersionedConflictOp('ghost', 0)).rejects.toThrow('版本化冲突不存在')
    expect(a.store.versionedConflicts.value.some((e) => e.record.id === 'ghost')).toBe(true)
    // 源不再 active（被移除/禁用）
    await saveSources(a.adapter, [])
    await expect(a.store.resolveVersionedConflictOp(conflict.id, 0)).rejects.toThrow('版本化冲突不存在')
    expect(a.store.versionedConflictCount.value).toBe(2)
  })
})

// ---- 合计计数与双列表 UI ----

function fakeCloudStore(opts: { legacy?: EntryConflict[]; versioned?: VersionedConflictEntry[] } = {}) {
  const mergeConflicts = ref<EntryConflict[]>(opts.legacy ?? [])
  const versionedConflicts = ref<VersionedConflictEntry[]>(opts.versioned ?? [])
  const conflictCount = computed(() => mergeConflicts.value.length)
  const versionedConflictCount = computed(() => versionedConflicts.value.filter((e) => !e.record.resolved).length)
  const resolveMergeConflictOp = vi.fn(async () => {})
  const resolveVersionedConflictOp = vi.fn(async () => {})
  const store = {
    mergeConflicts,
    versionedConflicts,
    conflictCount,
    versionedConflictCount,
    resolveMergeConflictOp,
    resolveVersionedConflictOp,
    vault: { entries: [otpEntry('e1', { issuer: 'GitHub', label: 'me@example.com' })], tags: [{ id: 't1', name: 'Work' }] },
  } as unknown as VueStore
  return { store, resolveMergeConflictOp, resolveVersionedConflictOp, mergeConflicts, versionedConflicts }
}

const VALID_VAULT = JSON.stringify({ version: 2, entries: [], tags: [], updatedAt: 0 })
function cloudPlatformStub(): CloudPlatform {
  return {
    loadSources: vi.fn(async () => []),
    saveSources: vi.fn(async () => {}),
    saveCred: vi.fn(async () => {}),
    removeCred: vi.fn(async () => {}),
    creds: {},
    readVaultJson: () => VALID_VAULT,
    persistDownloaded: vi.fn(async () => {}),
    loadSourceState: vi.fn(async () => ({ lastKnownRemoteRev: null, baseSnapshot: null })),
    saveSourceState: vi.fn(async () => {}),
    deviceId: vi.fn(async () => 'dev-test'),
    autoPrefs: { get: () => ({ onChange: false, onInterval: false, intervalMinutes: 60 }), set: () => {} },
  }
}

async function mountCard(store: VueStore) {
  const w = mount(CloudCard, {
    global: { plugins: [createTestI18n()] },
    props: { platform: cloudPlatformStub(), sessionSecret: 'pw', store },
  })
  await flushPromises()
  return w
}

describe('CloudCard / SyncPage 合计计数与字段级列表', () => {
  it('CloudCard：legacy 1 + v2 1 → banner 计数 2，两列表并渲染；v2 裁决调 resolveVersionedConflictOp', async () => {
    const { store, resolveVersionedConflictOp } = fakeCloudStore({
      legacy: [legacyConflict('e1')],
      versioned: [{ sourceId: 's1', record: vRecord('c1') }],
    })
    const w = await mountCard(store)
    expect(w.find('.conflict-banner').text()).toContain('2')
    expect(w.findComponent(MergeConflictList).exists()).toBe(true)
    expect(w.findComponent(VersionedConflictList).exists()).toBe(true)
    const row = w.find('.versioned-conflict-row')
    expect(row.text()).toContain('GitHub me@example.com')
    await row.findAll('button.versioned-conflict-pick')[1]!.trigger('click')
    await flushPromises()
    expect(resolveVersionedConflictOp).toHaveBeenCalledWith('c1', 1)
    expect(w.text()).toContain('冲突已裁决')
  })

  it('CloudCard：v2 裁决失败走 fail 通道（err 呈现、列表保留）', async () => {
    const { store } = fakeCloudStore({ versioned: [{ sourceId: 's1', record: vRecord('c1') }] })
    ;(store.resolveVersionedConflictOp as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('库存已锁定'))
    const w = await mountCard(store)
    await w.findAll('button.versioned-conflict-pick')[0]!.trigger('click')
    await flushPromises()
    expect(w.find('.err').text()).toContain('库存已锁定')
    expect(w.find('.versioned-conflict-row').exists()).toBe(true)
  })

  it('CloudCard：已裁决镜像记录不计入合计/不渲染 v2 列表（legacy-only 仍正常）', async () => {
    const { store } = fakeCloudStore({
      legacy: [legacyConflict('e1')],
      versioned: [{
        sourceId: 's1',
        record: vRecord('c-res', { resolved: true, resolvedStamp: { logicalTime: 3, deviceId: 'dev-a' } }),
      }],
    })
    const w = await mountCard(store)
    expect(w.find('.conflict-banner').text()).toContain('1')
    expect(w.findComponent(MergeConflictList).exists()).toBe(true)
    expect(w.findComponent(VersionedConflictList).exists()).toBe(false)
  })

  it('SyncPage 健康条：合计计数 = legacy + v2 open（反应式，不双计）', async () => {
    const adapter = createMemoryStorage()
    const s = createVueStore(adapter)
    await s.initStore()
    await s.addMergeConflictsOp([legacyConflict('e1')])
    await s.addVersionedConflictsOp('s1', [
      vRecord('c1'),
      vRecord('c2', { resolved: true, resolvedStamp: { logicalTime: 4, deviceId: 'dev-a' } }),
    ])
    expect(s.conflictCount.value).toBe(1)
    expect(s.versionedConflictCount.value).toBe(1)
    const w = mount(SyncPage, { global: { plugins: [createTestI18n()] }, props: { store: s } })
    await flushPromises()
    expect(w.find('.health-conflict').text()).toContain('2')
    // v2 清空后健康条降为 legacy 1；legacy 裁决后归零隐藏
    await s.addVersionedConflictsOp('s1', [])
    await flushPromises()
    expect(w.find('.health-conflict').text()).toContain('1')
    await s.resolveMergeConflictOp('e1', 'ours')
    await flushPromises()
    expect(w.find('.health-conflict').exists()).toBe(false)
  })
})
