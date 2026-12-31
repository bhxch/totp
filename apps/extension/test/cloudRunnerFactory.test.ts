/**
 * cloudRunnerFactory 直接单测（P2a 补全，此前零直接测试）：
 * - revSeal 三态（spec §1.2 静态保护）：加密 → DEK 密文落盘；未启用 → 明文回落；锁定在途 →
 *   seal 抛 'vault locked' 原样上抛（不得明文回落）；unseal 不可解（null）回落原文
 * - run 包装（T4/审查 I2）：onAuthFailure 暂存 → runner resolve 后转 reject + status 挂错误对象
 *   （否则 syncScheduler 凭据失效分类/停轮询永不触发）；无失效时正常 resolve、跨轮复位
 * - loadSources 装配：过滤 local 源与无凭据源；sourceName 缓存每轮刷新、取不到回退 id
 * - 桥接面：saveConflictBackup→addConflictCopy、onMergeConflicts fire-and-forget 失败不扩散、
 *   onConflicts→cloudConflictCount 落盘+badge、onRetentionDeleted→retentionNotes（deleted=0 不追加）、
 *   kdfProfile/persistAdopted/conflictCount/onManualConfirm/onProgress 透传
 *
 * mock 策略：@totp/ui 整模块 mock（createCloudSyncRunner 捕获 deps 供逐成员驱动——runner 本体
 * 由 ui 包测试覆盖，此处验证宿主装配接线；形状完整防 TypeError 假绿）；../src/store 只 mock
 * storageAdapter（内存键值），core 侧 loadSources/saveSources 真实走同一 adapter。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const testScope = vi.hoisted(() => ({
  adapterData: {} as Record<string, string>,
  /** 捕获工厂传入 createCloudSyncRunner 的完整 deps（桥接断言直接驱动各成员） */
  runnerDeps: null as import('@totp/ui').CloudRunnerDeps | null,
  /** runner.run 的可编程实现（onAuthFailure 由它模拟 runner 轮内上抛） */
  runImpl: null as null | ((mode?: 'auto' | 'manual' | 'pull') => Promise<void>),
}))

const oauthScope = vi.hoisted(() => ({
  gdriveOnCred: null as null | ((c: unknown) => void),
  gdriveCalls: 0,
  onedriveOnCred: null as null | ((c: unknown) => void),
}))

vi.mock('@totp/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@totp/core')>()
  const { vi: v } = await import('vitest')
  const fakeStore = () => ({
    list: v.fn(async () => [] as string[]),
    get: v.fn(async () => null),
    put: v.fn(async () => {}),
    delete: v.fn(async () => {}),
  })
  return {
    ...actual,
    createGDriveSyncStore: v.fn((_cred: unknown, opts?: { onCredChange?: (c: unknown) => void }) => {
      oauthScope.gdriveCalls++
      oauthScope.gdriveOnCred = opts?.onCredChange ?? null
      return fakeStore()
    }),
    createOneDriveSyncStore: v.fn((_cred: unknown, opts?: { onCredChange?: (c: unknown) => void }) => {
      oauthScope.onedriveOnCred = opts?.onCredChange ?? null
      return fakeStore()
    }),
  }
})

vi.mock('../src/store', async () => ({
  storageAdapter: {
    get: vi.fn(async (key: string) => testScope.adapterData[key] ?? null),
    set: vi.fn(async (key: string, value: string) => {
      testScope.adapterData[key] = value
    }),
    delete: vi.fn(async (key: string) => {
      delete testScope.adapterData[key]
    }),
  },
}))

vi.mock('@totp/ui', async () => {
  const fn = (await import('vitest')).vi.fn
  return {
    createCloudSyncRunner: fn((deps: import('@totp/ui').CloudRunnerDeps) => {
      testScope.runnerDeps = deps
      return {
        run: (mode?: 'auto' | 'manual' | 'pull') => testScope.runImpl!(mode),
      }
    }),
    createCloudBackend: fn((cred: { backend: string }) => ({
      id: cred.backend,
      put: fn(async () => {}),
      get: fn(async () => null),
      delete: fn(async () => {}),
      exists: fn(async () => false),
    })),
    requestMergeConfirm: fn(async (_preview: unknown) => true),
    setSyncProgress: fn(),
  }
})

import { createMemoryStorage, emptyVersionedSyncState, loadDeviceId, loadSyncState, saveSources, saveSyncState, SYNC_STATE_KEY, VERSIONED_SYNC_STATE_KEY } from '@totp/core'
import { createExtensionCloudRunner } from '../src/cloudRunnerFactory'
import { storageAdapter } from '../src/store'
import { CONFLICT_COPIES_KEY, listConflictCopies } from '../src/conflictCopies'
import { createCloudBackend, requestMergeConfirm, setSyncProgress } from '@totp/ui'
import { createRevSeal } from '@totp/ui/host'
import { installChromeShim } from './helpers/chromeShim'

// ext 惰性桥：conflictBadge 的 badge 能力探测读 globalThis.chrome（badge 用例现场注入 shim）
vi.mock('../src/extApi', async () => (await import('./helpers/extApiMock')).extApiMock())

/** zh 翻译桩（与 ui locale cloudAuto 段逐字一致；同 cloudCredStore.test 口径） */
const t = (key: string, params: Record<string, unknown> = {}): string => {
  const table: Record<string, string> = {
    'cloudAuto.noteSep': '；',
    'cloudAuto.retentionDeleted': '{name} 清理 {count} 份旧云备份',
    'cloudAuto.retentionUnsupported': '{name} 后端不支持远端清理',
  }
  return (table[key] ?? key).replace(/\{(\w+)\}/g, (_, k: string) => String(params[k]))
}

/** 宿主 store 替身：仅需工厂消费的成员（锁定态/口令/vault/凭据缓存/settings/冲突面/DEK seal） */
function makeStore(over: Partial<Record<string, unknown>> = {}): Parameters<typeof createExtensionCloudRunner>[0]['store'] {
  return {
    locked: { value: false },
    backupSecret: { value: 'pw' },
    vault: { entries: [{ uuid: 'e1' }], tags: [] },
    credsCache: {
      value: { webdav: { backend: 'webdav', serverUrl: 'https://dav', username: 'u', password: 'p' } },
    },
    settings: { backupKdfProfile: 'fast' },
    conflictCount: { value: 3 },
    versionedConflictCount: { value: 0 },
    replaceAllOp: vi.fn(async () => {}),
    addMergeConflictsOp: vi.fn(async () => {}),
    addVersionedConflictsOp: vi.fn(async () => {}),
    pruneVersionedConflictsOp: vi.fn(async () => {}),
    resolveVersionedConflictOp: vi.fn(async () => {}),
    setVersionedConflictResolver: vi.fn(),
    saveSourceCredOp: vi.fn(async () => {}),
    removeSourceCredOp: vi.fn(async () => {}),
    sealWithDek: vi.fn(async () => null as string | null),
    unsealWithDek: vi.fn(async () => null as string | null),
    ...over,
  } as never
}

const WEBDAV_CRED = { backend: 'webdav' as const, serverUrl: 'https://dav', username: 'u', password: 'p' }

/** 测试内直读的内存 adapter（与 mock 的 storageAdapter 共享同一键值空间） */
function memoryAdapter() {
  return {
    get: async (k: string) => testScope.adapterData[k] ?? null,
    set: async (k: string, v: string) => {
      testScope.adapterData[k] = v
    },
    delete: async (k: string) => {
      delete testScope.adapterData[k]
    },
  }
}

/** 类型视图直调（type-level import 不受 vi.mock 影响）：按 createCloudSyncRunner 参数类型
 *  断言接线，可选成员以 `!` 显式标注（mock 装配恒提供） */
function deps(): import('@totp/ui').CloudRunnerDeps {
  return testScope.runnerDeps!
}

beforeEach(() => {
  vi.clearAllMocks() // 调用记录不跨用例累积（mock 工厂为模块级单例）
  for (const k of Object.keys(testScope.adapterData)) delete testScope.adapterData[k]
  testScope.runImpl = async () => {}
})

describe('revSeal 三态（spec §1.2 静态保护，锁定态拒落明文）', () => {
  it('加密态：sealWithDek 非空 → baseSnapshot 以 DEK 密文落盘（明文子串不落盘），读回一致', async () => {
    const store = makeStore({
      sealWithDek: vi.fn(async (plain: string) => `ENC:${btoa(plain)}`),
      unsealWithDek: vi.fn(async (sealed: string) => atob(sealed.slice(4))),
    })
    const state = { lastKnownRemoteRev: 5, baseSnapshot: 'SECRET-BASE-SNAPSHOT' }
    await saveSyncState(memoryAdapter() as never, 'src', state, createRevSeal(store))
    const raw = testScope.adapterData['cloudSyncState']!
    expect(raw).toContain('ENC:')
    expect(raw).not.toContain('SECRET-BASE-SNAPSHOT')
    expect(await loadSyncState(memoryAdapter() as never, 'src', createRevSeal(store))).toEqual(state)
  })

  it('未启用加密（seal 返回 null）→ 明文回落落盘；unseal 返回 null（非密文）→ 回落原文可解析', async () => {
    const store = makeStore() // sealWithDek/unsealWithDek 缺省 resolve null
    const state = { lastKnownRemoteRev: 2, baseSnapshot: 'PLAIN-BASE' }
    await saveSyncState(memoryAdapter() as never, 'src', state, createRevSeal(store))
    expect(testScope.adapterData['cloudSyncState']!).toContain('PLAIN-BASE') // 明文库明文落盘（与 core 缺省语义对齐）
    expect(await loadSyncState(memoryAdapter() as never, 'src', createRevSeal(store))).toEqual(state)
  })

  it('锁定在途（sealWithDek 抛 vault locked）→ 整体失败上抛，绝不回落明文落盘', async () => {
    const store = makeStore({
      sealWithDek: vi.fn(async () => {
        throw new Error('vault locked')
      }),
    })
    await expect(
      saveSyncState(memoryAdapter() as never, 'src', { lastKnownRemoteRev: 5, baseSnapshot: 'SECRET' }, createRevSeal(store)),
    ).rejects.toThrow('vault locked')
    expect(testScope.adapterData['cloudSyncState']).toBeUndefined() // 零明文落盘（按下轮重做处理）
  })
})

describe('createExtensionCloudRunner 装配（deps 逐成员接线）', () => {
  it('runner 构造：锁态/口令/vault 快照/kdfProfile/conflictCount 均取自注入 store', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const store = makeStore()
    createExtensionCloudRunner({ store, t })
    expect(deps().isLocked()).toBe(false)
    expect(deps().getSecret()).toBe('pw')
    expect(JSON.parse(deps().getVaultJson() as never as string)).toEqual(store.vault)
    expect(deps().kdfProfile!()).toBe('fast') // store.settings.backupKdfProfile 透传
    expect(deps().conflictCount!()).toBe(3)
    // onError 桥：runner 全程意外抛错时 console.warn 留痕
    deps().onError!('意外错误')
    expect(warnSpy).toHaveBeenCalledWith('[cloudAutoSync]', '意外错误')
    warnSpy.mockRestore()
  })

  it('loadSources：过滤 local 源与无凭据源，只装配「启用云源×凭据」对；sourceName 缓存刷新与回退 id', async () => {
    createExtensionCloudRunner({ store: makeStore(), t })
    await saveSources(memoryAdapter() as never, [
      { id: 'webdav', kind: 'webdav', name: '我的网盘', retention: { type: 'overwrite' }, enabled: true, role: 'primary' },
      { id: 'gist', kind: 'gist', name: 'Gist 备份', retention: { type: 'overwrite' }, enabled: true, role: 'replica' },
      { id: 'local', kind: 'local', name: '本地目录', retention: { type: 'overwrite' }, enabled: true, role: 'replica' },
    ] as never)
    const pairs = await deps().loadSources()
    // local 源归本地备份卡（extension 无）；gist 无凭据（credsCache 缺席）→ 跳过不阻塞
    expect(pairs.map((p) => p.source.id)).toEqual(['webdav'])
    // sourceName：loadSources 装配时刷新缓存 → 显示名；缓存外 id 回退原值
    expect(deps().sourceName!('webdav')).toBe('我的网盘')
    expect(deps().sourceName!('ghost')).toBe('ghost')
    // 每轮刷新：改名后 loadSources 再次装配 → 新显示名生效
    await saveSources(memoryAdapter() as never, [
      { id: 'webdav', kind: 'webdav', name: '改名网盘', retention: { type: 'overwrite' }, enabled: true, role: 'primary' },
    ] as never)
    await deps().loadSources()
    expect(deps().sourceName!('webdav')).toBe('改名网盘')
  })

  it('loadSyncState/saveSyncState 桥接 storageAdapter + revSeal（未启用加密=明文往返）；deviceId 持久化', async () => {
    createExtensionCloudRunner({ store: makeStore(), t })
    await deps().saveSyncState('src', { lastKnownRemoteRev: 4, baseSnapshot: '{"v":2}' })
    expect(await deps().loadSyncState('src')).toEqual({ lastKnownRemoteRev: 4, baseSnapshot: '{"v":2}' })
    // bag 为 JSON 对象（明文形态，键 cloudSyncState），内嵌快照串经转义存储
    expect(testScope.adapterData['cloudSyncState']).toContain('"lastKnownRemoteRev":4')
    expect(testScope.adapterData['cloudSyncState']).toContain('baseSnapshot')
    // deviceId：经 core loadDeviceId 持久（二次同值）
    const d1 = await deps().deviceId()
    expect(d1).toMatch(/^[0-9a-f-]{36}$/)
    expect(await loadDeviceId(memoryAdapter() as never)).toBe(d1)
  })

  it('内容门基线（cloudContentHash）与 makeBackend/persistAdopted 透传', async () => {
    const store = makeStore()
    createExtensionCloudRunner({ store, t })
    expect(await deps().loadContentHash()).toBeNull()
    await deps().saveContentHash('abc123')
    expect(testScope.adapterData['cloudContentHash']).toBe('abc123')
    await deps().saveContentHash(null)
    expect(testScope.adapterData['cloudContentHash']).toBeUndefined() // null=删除（强制下轮重试）
    // makeBackend → ui createCloudBackend(cred)
    deps().makeBackend(WEBDAV_CRED)
    expect(createCloudBackend).toHaveBeenCalledWith(WEBDAV_CRED)
    // persistAdopted → store.replaceAllOp(JSON.parse(json))
    await deps().persistAdopted('{"entries":[{"uuid":"r1"}]}')
    expect(store.replaceAllOp).toHaveBeenCalledWith({ entries: [{ uuid: 'r1' }] })
  })

  it('saveConflictBackup → addConflictCopy（storage.local 列表），返回副本名', async () => {
    createExtensionCloudRunner({ store: makeStore(), t })
    const name = await deps().saveConflictBackup!('webdav', new TextEncoder().encode('ENVELOPE'))
    expect(name).toMatch(/^conflict-webdav-\d{8}-\d{6}\.totpbackup$/)
    const list = await listConflictCopies(memoryAdapter() as never)
    expect(list).toHaveLength(1)
    expect(list[0]!.name).toBe(name)
    expect(testScope.adapterData[CONFLICT_COPIES_KEY]).toBeDefined()
  })

  it('onMergeConflicts fire-and-forget：入库 reject 不扩散（console.warn 留痕，不抛出）', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const store = makeStore({ addMergeConflictsOp: vi.fn(async () => { throw new Error('锁定态入库失败') }) })
      createExtensionCloudRunner({ store, t })
      expect(() => deps().onMergeConflicts!([{ entryId: 'e1' }] as never)).not.toThrow()
      await new Promise((r) => setTimeout(r, 0))
      expect(store.addMergeConflictsOp).toHaveBeenCalled()
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('onConflicts → cloudConflictCount 落盘 + action badge「!」/0 清空（存在性守卫经 chromeShim）', async () => {
    const shim = installChromeShim()
    try {
      createExtensionCloudRunner({ store: makeStore(), t })
      deps().onConflicts!(2)
      await new Promise((r) => setTimeout(r, 0))
      expect(testScope.adapterData['cloudConflictCount']).toBe('2')
      expect(shim.setBadgeText).toHaveBeenCalledWith({ text: '!' })
      deps().onConflicts!(0)
      await new Promise((r) => setTimeout(r, 0))
      expect(shim.setBadgeText).toHaveBeenLastCalledWith({ text: '' })
    } finally {
      shim.restore()
    }
  })

  it('onRetentionDeleted → retentionNotes 并入 recordStatus summary（deleted=0 不追加，不跨轮残留）', async () => {
    createExtensionCloudRunner({ store: makeStore(), t })
    deps().onRetentionDeleted!('我的网盘', 3)
    deps().onRetentionDeleted!('Gist', -1)
    deps().onRetentionDeleted!('无信息量', 0) // deleted=0 → null 不追加
    deps().recordStatus!(true, 'webdav: 已上传')
    await new Promise((r) => setTimeout(r, 0))
    const record = JSON.parse(testScope.adapterData['cloudAutoStatus']!) as { ok: boolean; summary: string }
    expect(record.ok).toBe(true)
    expect(record.summary).toBe('webdav: 已上传；我的网盘 清理 3 份旧云备份；Gist 后端不支持远端清理')
    // 清空后不跨轮残留：下一轮 recordStatus 不再拼接旧 notes
    deps().recordStatus!(true, '第二轮')
    await new Promise((r) => setTimeout(r, 0))
    const second = JSON.parse(testScope.adapterData['cloudAutoStatus']!) as { summary: string }
    expect(second.summary).toBe('第二轮')
  })

  it('onManualConfirm/onProgress 桥接 cloudSyncBridge（requestMergeConfirm/setSyncProgress 透传）', async () => {
    createExtensionCloudRunner({ store: makeStore(), t })
    const preview = { conflicts: [], mergeDegraded: false, sourceName: '我的网盘' }
    expect(await deps().onManualConfirm!(preview)).toBe(true)
    expect(requestMergeConfirm).toHaveBeenCalledWith(preview)
    deps().onProgress!(1, 2)
    expect(setSyncProgress).toHaveBeenCalledWith(1, 2)
  })
})

describe('run 包装（T4 凭据失效 → resolve 后转 reject）', () => {
  it('onAuthFailure 暂存：runner resolve 后 run 转 reject，status 挂错误对象（结构化判定优先）', async () => {
    const runner = createExtensionCloudRunner({ store: makeStore(), t })
    testScope.runImpl = async () => {
      deps().onAuthFailure!('Google Drive 请求失败（HTTP 401）', 401)
    }
    const err = await runner.run('auto').then(() => null, (e: unknown) => e)
    expect((err as Error).message).toBe('Google Drive 请求失败（HTTP 401）')
    expect((err as Error & { status?: number }).status).toBe(401)
  })

  it('无 status 的凭据失效消息 → reject 不挂 status（调度器消息兜底分类）', async () => {
    const runner = createExtensionCloudRunner({ store: makeStore(), t })
    testScope.runImpl = async () => {
      deps().onAuthFailure!('WebDAV 请求失败（HTTP 403）')
    }
    const err = await runner.run('pull').then(() => null, (e: unknown) => e)
    expect((err as Error).message).toContain('403')
    expect((err as Error & { status?: number }).status).toBeUndefined()
  })

  it('无凭据失效 → 正常 resolve；失效跨轮复位（上一轮失败不毒化下一轮）', async () => {
    const runner = createExtensionCloudRunner({ store: makeStore(), t })
    let fail = true
    testScope.runImpl = async () => {
      if (fail) deps().onAuthFailure!('S3 请求失败（HTTP 401）', 401)
    }
    await expect(runner.run('auto')).rejects.toThrow('S3 请求失败')
    fail = false
    await expect(runner.run('auto')).resolves.toBeUndefined() // 复位：不再误抛
  })
})

describe('版本化同步装配（Task 14：租约/状态/SyncStore/冲突回调）', () => {
  it('makeSyncLease 注入 Web Locks 租约（ifAvailable 非阻塞）；缺 Web Locks API 返回 null（v2 不 eligible 回退旧路径）', async () => {
    const requests: Array<{ name: string; options: unknown }> = []
    const held = new Set<string>()
    const fakeLocks = {
      request(name: string, options: { ifAvailable?: boolean }, cb: (lock: { name: string } | null) => unknown) {
        requests.push({ name, options })
        if (options?.ifAvailable && held.has(name)) return Promise.resolve().then(() => cb(null))
        held.add(name)
        // 对齐 Web Locks：回调返回的 promise（租约 hold）完成即释放
        return Promise.resolve().then(() => cb({ name })).finally(() => held.delete(name))
      },
    }
    vi.stubGlobal('navigator', { locks: fakeLocks })
    try {
      createExtensionCloudRunner({ store: makeStore(), t })
      const lease = deps().makeSyncLease!('w1')
      expect(lease).not.toBeNull()
      const h = await lease!.acquire('w1')
      expect(h).not.toBeNull()
      expect(requests[0]).toEqual({ name: 'totp-sync:w1', options: { ifAvailable: true } })
      // 同 key 占用中 → ifAvailable 回调收 null → acquire 返回 null；busy 语义：isAvailable 仍为 true
      // （区别于锁后端抛错/缺 API 时 isAvailable=false → runner 回退旧路径）
      expect(await lease!.acquire('w1')).toBeNull()
      expect(await lease!.isAvailable?.()).toBe(true)
      await h!.release()
    } finally {
      vi.unstubAllGlobals()
    }
    // 宿主缺 Web Locks API（navigator 缺失或 locks 缺失）→ 工厂返回 null（Single predicate webLocksAvailable）
    // → runner 判 v2 不 eligible 回退旧同步路径
    for (const nav of [undefined, {}]) {
      vi.stubGlobal('navigator', nav)
      try {
        createExtensionCloudRunner({ store: makeStore(), t })
        expect(deps().makeSyncLease!('w1')).toBeNull()
      } finally {
        vi.unstubAllGlobals()
      }
    }
  })

  it('Web Locks request 抛错 → acquire null 且 isAvailable=false（与 busy 区分）；全程零 fetch/存储网络', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const throwingLocks = {
      request: vi.fn(() => {
        throw new Error('locks backend failed')
      }),
    }
    vi.stubGlobal('navigator', { locks: throwingLocks })
    try {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      createExtensionCloudRunner({ store: makeStore(), t })
      const lease = deps().makeSyncLease!('w1')!
      expect(lease).not.toBeNull()
      expect(await lease.acquire('w1')).toBeNull()
      expect(await lease.isAvailable?.()).toBe(false) // 后端错误：runner 本轮回退旧路径（非 busy 跳过）
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(vi.mocked(storageAdapter.get)).not.toHaveBeenCalled()
      expect(vi.mocked(storageAdapter.set)).not.toHaveBeenCalled()
      warnSpy.mockRestore()
    } finally {
      vi.unstubAllGlobals()
      fetchSpy.mockRestore()
    }
  })

  it('loadVersionedState/saveVersionedState 分键 cloudSyncStateV2 经 revSeal 往返（加密库密文落盘，旧键不触碰）', async () => {
    const store = makeStore({
      sealWithDek: vi.fn(async (plain: string) => `ENC:${btoa(plain)}`),
      unsealWithDek: vi.fn(async (sealed: string) => (sealed.startsWith('ENC:') ? atob(sealed.slice(4)) : null)),
    })
    createExtensionCloudRunner({ store, t })
    const st = { ...emptyVersionedSyncState(), pendingPublish: true }
    await deps().saveVersionedState!('w1', st)
    expect(await deps().loadVersionedState!('w1')).toEqual(st)
    const raw = testScope.adapterData[VERSIONED_SYNC_STATE_KEY]!
    expect(raw.startsWith('ENC:')).toBe(true)
    expect(raw).not.toContain('pendingPublish')
    expect(testScope.adapterData[SYNC_STATE_KEY]).toBeUndefined() // 旧 rev 基线键不受影响
    // 未启用加密（seal 返回 null）→ 明文回落（明文库语义）
    const plainStore = makeStore()
    createExtensionCloudRunner({ store: plainStore, t })
    await deps().saveVersionedState!('w2', st)
    expect(testScope.adapterData[VERSIONED_SYNC_STATE_KEY]).toContain('pendingPublish')
    expect(await deps().loadVersionedState!('w2')).toEqual(st)
  })

  it('makeSyncStore 走 core createSyncStore（五 provider 适配器形状）；onVersionedConflicts 缺省 no-op', () => {
    createExtensionCloudRunner({ store: makeStore(), t })
    const syncStore = deps().makeSyncStore!(WEBDAV_CRED)
    expect(typeof syncStore.list).toBe('function')
    expect(typeof syncStore.get).toBe('function')
    expect(typeof syncStore.put).toBe('function')
    expect(typeof syncStore.delete).toBe('function')
    expect(() => deps().makeSyncStore!({ backend: 'unknown' } as never)).toThrow('未知的同步 provider')
    // GDrive/OneDrive 缺省直造适配器并转发 OAuth onCredChange（回存轮转凭据）
    for (const c of [
      { backend: 'gdrive', accessToken: 'a' },
      { backend: 'onedrive', accessToken: 'a' },
    ] as const) {
      const s2 = deps().makeSyncStore!(c as never)
      expect(typeof s2.list).toBe('function')
      expect(typeof s2.put).toBe('function')
    }
    expect(() => deps().onVersionedConflicts!([{ id: 'c1' } as never])).not.toThrow()
  })

  it('版本化冲突账本接线（Task 15）：镜像桥 add/prune、versionedConflictCount 独立计数、注册解决器', async () => {
    const addVersionedConflictsOp = vi.fn(async () => {})
    const pruneVersionedConflictsOp = vi.fn(async () => {})
    const setVersionedConflictResolver = vi.fn()
    const store = makeStore({
      conflictCount: { value: 1 },
      versionedConflictCount: { value: 2 },
      addVersionedConflictsOp,
      pruneVersionedConflictsOp,
      setVersionedConflictResolver,
    })
    createExtensionCloudRunner({ store, t })
    expect(setVersionedConflictResolver).toHaveBeenCalledWith(expect.any(Function))
    const recs = [{ id: 'c1' }] as never
    expect(() => deps().onVersionedConflicts!(recs as never, 'webdav')).not.toThrow()
    expect(pruneVersionedConflictsOp).toHaveBeenCalledWith('webdav') // 按活跃源回收其它源幽灵条目
    expect(addVersionedConflictsOp).toHaveBeenCalledWith('webdav', recs)
    // legacy 与 v2 分源计数：legacy conflictCount 不被 versionedConflictCount 污染
    expect(deps().conflictCount!()).toBe(1)
    expect(deps().versionedConflictCount!()).toBe(2)
    // 注册的解决器：源不存在（adapter 无 backupSources）→ 抛「版本化冲突不存在」
    const resolver = setVersionedConflictResolver.mock.calls[0]![0] as (id: string, pick: 0 | 1, sourceId: string) => Promise<void>
    await expect(resolver('c1', 0, 'webdav')).rejects.toThrow('版本化冲突不存在')
    // 锁定态统一中文错误「库已锁定」（Minor 6）
    const lockedResolver = vi.fn()
    const lockedStore = makeStore({ locked: { value: true }, setVersionedConflictResolver: lockedResolver })
    createExtensionCloudRunner({ store: lockedStore, t })
    const lockedFn = lockedResolver.mock.calls[0]![0] as (id: string, pick: 0 | 1, sourceId: string) => Promise<void>
    await expect(lockedFn('c1', 0, 'webdav')).rejects.toThrow('库已锁定')
    // 镜像入库失败仅告警不扩散（fire-and-forget）
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const failing = makeStore({ addVersionedConflictsOp: vi.fn(async () => { throw new Error('vault locked') }) })
      createExtensionCloudRunner({ store: failing, t })
      expect(() => deps().onVersionedConflicts!(recs as never, 'webdav')).not.toThrow()
      await new Promise((r) => setTimeout(r, 0))
      expect(warnSpy).toHaveBeenCalledWith('[cloudAutoSync] 版本化冲突记录入库失败', expect.any(Error))
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('锁定/缺租约新用例零网络：不触达 storageAdapter/fetch，构造租约不发起 Web Locks request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const request = vi.fn()
    vi.stubGlobal('navigator', { locks: { request } })
    try {
      const store = makeStore({ locked: { value: true } })
      createExtensionCloudRunner({ store, t })
      expect(deps().isLocked()).toBe(true)
      expect(deps().getSecret()).toBe('pw') // 口令读取不触达网络；runner 先判 isLocked 即 return
      expect(deps().makeSyncLease!('w1')).not.toBeNull()
      expect(request).not.toHaveBeenCalled() // 仅构造租约；未 acquire 不请求锁
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(vi.mocked(storageAdapter.get)).not.toHaveBeenCalled()
      expect(vi.mocked(storageAdapter.set)).not.toHaveBeenCalled()
      // 缺 Web Locks API：租约工厂直接 null，同样零网络
      vi.stubGlobal('navigator', {})
      createExtensionCloudRunner({ store, t })
      expect(deps().makeSyncLease!('w1')).toBeNull()
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(vi.mocked(storageAdapter.set)).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
      fetchSpy.mockRestore()
    }
  })
})

describe('版本化适配器 OAuth onCredChange 回存（复审 out-of-scope + Minor 11）', () => {
  it('makeSyncStore/makeBackend 透传 GDrive/OneDrive/Gist 回调并按 sourceId 触发 saveSourceCredOp 回存', async () => {
    const saveSourceCredOp = vi.fn(async () => {})
    const store = makeStore({ saveSourceCredOp })
    createExtensionCloudRunner({ store, t })
    const gdriveCred = {
      backend: 'gdrive',
      accessToken: 'a',
      oauth: { clientId: 'c', clientSecret: 's', refreshToken: 'r-old' },
    }
    // makeSyncStore(gdrive, sourceId) → 直造适配器收到 onCredChange；轮转回调触发 saveSourceCredOp(sourceId, next)
    deps().makeSyncStore!(gdriveCred as never, 'w1')
    expect(oauthScope.gdriveCalls).toBeGreaterThanOrEqual(1)
    expect(oauthScope.gdriveOnCred).not.toBeNull()
    const rotated = {
      ...gdriveCred,
      accessToken: 'a-new',
      oauth: { ...gdriveCred.oauth, refreshToken: 'r-new' },
    }
    oauthScope.gdriveOnCred!(rotated)
    await new Promise((r) => setTimeout(r, 0))
    expect(saveSourceCredOp).toHaveBeenCalledWith('w1', rotated)
    // OneDrive 同样转发 onCredChange
    deps().makeSyncStore!({ backend: 'onedrive', accessToken: 'a' } as never, 'w2')
    expect(oauthScope.onedriveOnCred).not.toBeNull()
    saveSourceCredOp.mockClear()
    oauthScope.onedriveOnCred!({ backend: 'onedrive', accessToken: 'a2' })
    await new Promise((r) => setTimeout(r, 0))
    expect(saveSourceCredOp).toHaveBeenCalledWith('w2', { backend: 'onedrive', accessToken: 'a2' })
    // makeBackend：GDrive 后端收到 onCredChange（首推建 fileId/轮转回存），按 sourceId 落保管区
    saveSourceCredOp.mockClear()
    vi.mocked(createCloudBackend).mockClear()
    deps().makeBackend(gdriveCred as never, 'w3')
    expect(createCloudBackend).toHaveBeenCalledTimes(1)
    const [calledCred, backendCb] = vi.mocked(createCloudBackend).mock.calls.at(-1)! as [unknown, (c: unknown) => void]
    expect(calledCred).toEqual(gdriveCred)
    expect(typeof backendCb).toBe('function')
    backendCb({ ...gdriveCred, fileId: 'f-new' })
    expect(saveSourceCredOp).toHaveBeenCalledWith('w3', expect.objectContaining({ fileId: 'f-new' }))
    // Gist public 探测也转发 onCredChange；webdav 无该能力仍单参调用（既有测试兼容）
    vi.mocked(createCloudBackend).mockClear()
    deps().makeBackend({ backend: 'gist', token: 't', gistId: 'g' } as never, 'w4')
    expect(vi.mocked(createCloudBackend).mock.calls.at(-1)![1]).toEqual(expect.any(Function))
    vi.mocked(createCloudBackend).mockClear()
    deps().makeBackend(WEBDAV_CRED)
    expect(createCloudBackend).toHaveBeenCalledWith(WEBDAV_CRED)
  })
})
