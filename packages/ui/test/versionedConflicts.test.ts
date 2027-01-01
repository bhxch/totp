// packages/ui/test/versionedConflicts.test.ts
// Task 15：v2 冲突账本（store/conflictLedger 扩展）+ 宿主 runner 镜像/解决器（真实 VueStore）
// + CloudCard/SyncPage 合计计数与双列表渲染（legacy + v2 不双计）+ 评审修复回归
// （懒绑定/幽灵回收/并发裁决/两段持久化失败回滚/多上下文重载）。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { computed, ref } from 'vue'
import {
  VAULT_KEY, VERSIONED_CONFLICTS_KEY, VERSIONED_SYNC_STATE_KEY, createMemoryStorage, isDirty,
  loadVersionedConflictEntries, loadVersionedSyncState, saveSources,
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

  it('resolveVersionedConflictOp：按 sourceId+id 精确定位；注入解决器收 (id,pick,sourceId)，成功移除并落盘，失败保留', async () => {
    const counts: number[] = []
    const { s } = await unlockedStore({ onConflictCountChanged: (n) => counts.push(n) })
    await s.addMergeConflictsOp([legacyConflict('e1')])
    await s.addVersionedConflictsOp('s1', [vRecord('c1'), vRecord('c2')])
    // 同冲突 id 不同源：带 sourceId 定位只移除该源条目（Minor 1）
    await s.addVersionedConflictsOp('s2', [vRecord('c1')])
    const resolver = vi.fn(async () => {})
    s.setVersionedConflictResolver(resolver)
    await s.resolveVersionedConflictOp('c1', 1, 's2')
    expect(resolver).toHaveBeenCalledWith('c1', 1, 's2')
    expect(s.versionedConflicts.value.map((e) => `${e.sourceId}:${e.record.id}`)).toEqual(['s1:c1', 's1:c2'])
    expect(s.versionedConflictCount.value).toBe(2)
    expect(counts).toEqual([3]) // legacy 1 + v2 open 2（裁决后合计，与 runner onConflicts 同口径）
    // 落盘同步：解锁重载仍无被裁决条目
    s.lock()
    await s.unlock(PW)
    expect(s.versionedConflicts.value.map((e) => `${e.sourceId}:${e.record.id}`)).toEqual(['s1:c1', 's1:c2'])
    // 解决器失败（非「不存在」）：条目保留可重试
    const failing = vi.fn(async () => {
      throw new Error('boom')
    })
    s.setVersionedConflictResolver(failing)
    await expect(s.resolveVersionedConflictOp('c2', 0)).rejects.toThrow('boom')
    expect(s.versionedConflicts.value.some((e) => e.record.id === 'c2')).toBe(true)
    // 解决器报「版本化冲突不存在」：幽灵条目丢弃（Important 1）并照常上抛
    const ghostResolver = vi.fn(async () => {
      throw new Error('版本化冲突不存在')
    })
    s.setVersionedConflictResolver(ghostResolver)
    await expect(s.resolveVersionedConflictOp('c2', 0)).rejects.toThrow('版本化冲突不存在')
    expect(s.versionedConflicts.value.map((e) => `${e.sourceId}:${e.record.id}`)).toEqual(['s1:c1'])
    expect(s.versionedConflictCount.value).toBe(1)
    // 注销解决器
    s.setVersionedConflictResolver(null)
    await expect(s.resolveVersionedConflictOp('c1', 0)).rejects.toThrow('版本化冲突解决器未注册')
  })

  it('pruneVersionedConflictsOp 只保留活跃源（null 清空全部）；无变化不写盘；落盘失败回滚内存', async () => {
    const { adapter, s } = await unlockedStore()
    await s.addVersionedConflictsOp('s1', [vRecord('c1')])
    await s.addVersionedConflictsOp('s2', [vRecord('c2')])
    await s.pruneVersionedConflictsOp('s2')
    expect(s.versionedConflicts.value.map((e) => `${e.sourceId}:${e.record.id}`)).toEqual(['s2:c2'])
    // 无变化（仅保留 s2 仍全为 s2）跳过写盘（不触发 adapter.set）
    const setSpy = vi.spyOn(adapter, 'set')
    await s.pruneVersionedConflictsOp('s2')
    expect(setSpy).not.toHaveBeenCalled()
    setSpy.mockRestore()
    // 落盘失败 → 回滚内存（与盘一致），下次重试
    const origSet = adapter.set.bind(adapter)
    adapter.set = vi.fn(async (key, val) => {
      if (key === VERSIONED_CONFLICTS_KEY) throw new Error('disk full')
      return origSet(key, val)
    })
    await expect(s.pruneVersionedConflictsOp(null)).rejects.toThrow('disk full')
    expect(s.versionedConflicts.value.map((e) => `${e.sourceId}:${e.record.id}`)).toEqual(['s2:c2'])
    adapter.set = origSet
    await s.pruneVersionedConflictsOp(null)
    expect(s.versionedConflicts.value).toEqual([])
    expect(s.versionedConflictCount.value).toBe(0)
  })

  it('resolveVersioned 镜像落盘失败回滚内存；随后解决器报不存在时幽灵清理自愈', async () => {
    const counts: number[] = []
    const { adapter, s } = await unlockedStore({ onConflictCountChanged: (n) => counts.push(n) })
    await s.addVersionedConflictsOp('s1', [vRecord('c1')])
    s.setVersionedConflictResolver(vi.fn(async () => {}))
    const origSet = adapter.set.bind(adapter)
    let failOnce = true
    adapter.set = vi.fn(async (key, val) => {
      if (key === VERSIONED_CONFLICTS_KEY && failOnce) {
        failOnce = false
        throw new Error('disk full')
      }
      return origSet(key, val)
    })
    await expect(s.resolveVersionedConflictOp('c1', 0, 's1')).rejects.toThrow('disk full')
    expect(s.versionedConflicts.value.map((e) => e.record.id)).toEqual(['c1']) // 回滚内存（与盘旧值一致）
    expect(counts).toEqual([]) // 失败不误报计数
    adapter.set = origSet
    // 真实 state 已解决 → 再次裁决遇「不存在」幽灵清理：条目移除、落盘、计数回调
    s.setVersionedConflictResolver(vi.fn(async () => {
      throw new Error('版本化冲突不存在')
    }))
    await expect(s.resolveVersionedConflictOp('c1', 0, 's1')).rejects.toThrow('版本化冲突不存在')
    expect(s.versionedConflicts.value).toEqual([])
    expect(counts).toEqual([0])
    s.lock()
    await s.unlock(PW)
    expect(s.versionedConflicts.value).toEqual([])
  })

  it('addVersioned 落盘失败：内存保留本轮镜像（真实同步结果不回滚），后续写盘/解锁重载自愈', async () => {
    const { adapter, s } = await unlockedStore()
    const origSet = adapter.set.bind(adapter)
    let failOnce = true
    adapter.set = vi.fn(async (key, val) => {
      if (key === VERSIONED_CONFLICTS_KEY && failOnce) {
        failOnce = false
        throw new Error('disk full')
      }
      return origSet(key, val)
    })
    await expect(s.addVersionedConflictsOp('s1', [vRecord('c1')])).rejects.toThrow('disk full')
    expect(s.versionedConflictCount.value).toBe(1) // 内存保留本轮真实 open 记录（不回滚）
    adapter.set = origSet
    await s.addVersionedConflictsOp('s1', [vRecord('c1'), vRecord('c2')]) // 后续写盘覆盖旧盘面
    s.lock()
    await s.unlock(PW)
    expect(s.versionedConflicts.value.map((e) => e.record.id)).toEqual(['c1', 'c2'])
  })

  it('epoch 陈旧 reload 丢弃：reload 读盘期间 addVersioned 更新（epoch 变化）→ 旧盘面不覆盖且后续写盘保留新镜像（Low 4）', async () => {
    const adapter = createMemoryStorage()
    let notify: (p: { vault?: boolean; settings?: boolean; secretBag?: boolean; versionedConflicts?: boolean }) => void = () => {}
    const s = createVueStore(adapter, { registerSync: (cb) => { notify = cb }, selfWriteSuppressMs: 0 })
    await s.initStore()
    s.registerStorageSync()
    await s.addVersionedConflictsOp('s1', [vRecord('c1')])
    const origGet = adapter.get.bind(adapter)
    let started!: () => void
    const startedP = new Promise<void>((r) => { started = r })
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    let armed = true
    adapter.get = vi.fn(async (key) => {
      if (key === VERSIONED_CONFLICTS_KEY && armed) {
        armed = false
        started()
        await gate
      }
      return origGet(key)
    })
    notify({ versionedConflicts: true }) // 触发 reload，读盘阻塞在旧盘面 c1 上
    await startedP
    const addP = s.addVersionedConflictsOp('s1', [vRecord('c2')]) // reload 读盘期间本地 mutation（epoch++）
    release()
    await addP
    await new Promise((r) => setTimeout(r, 0))
    // 无 epoch 校验时 reload 会用旧 c1 覆盖 ref，随后 add 的写盘任务把 c1 写回盘面；正确结果保持 c2
    expect(s.versionedConflicts.value.map((e) => e.record.id)).toEqual(['c2'])
    expect((await loadVersionedConflictEntries(adapter)).map((e) => e.record.id)).toEqual(['c2'])
  })

  it('锁定清空不变量 + 锁定代数丢弃陈旧写盘：锁定态 add 不改 ref；锁定再解锁后陈旧入队 save 丢弃（Low 1）', async () => {
    const { adapter, s } = await unlockedStore()
    await s.addVersionedConflictsOp('s1', [vRecord('c1')])
    const dek = s.getCurrentDek()!
    // ① 锁定态 addVersioned：锁定检查先于 ref 修改 → 拒绝且不把秘密写回内存、不触达写盘
    s.lock()
    const setSpy = vi.spyOn(adapter, 'set')
    await expect(s.addVersionedConflictsOp('s1', [vRecord('c2')])).rejects.toThrow('库已锁定')
    expect(s.versionedConflicts.value).toEqual([])
    expect(s.versionedConflictCount.value).toBe(0)
    expect(setSpy).not.toHaveBeenCalled()
    setSpy.mockRestore()
    await s.unlockWithDek(dek)
    expect(s.versionedConflicts.value.map((e) => e.record.id)).toEqual(['c1'])
    // ② 入队后锁定再解锁：陈旧写盘任务捕获锁定代数，执行时已不匹配 → 丢弃（不把锁定前 ref/清空态写盘）
    const dek2 = s.getCurrentDek()!
    const origSet = adapter.set.bind(adapter)
    let started!: () => void
    const startedP = new Promise<void>((r) => { started = r })
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    let armed = true
    let ledgerSetCalls = 0
    adapter.set = vi.fn(async (key, val) => {
      if (key === VERSIONED_CONFLICTS_KEY) {
        ledgerSetCalls++
        if (armed) {
          armed = false
          started()
          await gate
          throw new Error('gated-write')
        }
      }
      return origSet(key, val)
    })
    const p1 = s.addVersionedConflictsOp('s1', [vRecord('c2')]).catch(() => {}) // 写盘在途阻塞
    await startedP
    const p2 = s.addVersionedConflictsOp('s1', [vRecord('c3')]) // 入队等待（捕获锁定前代数）
    s.lock()
    expect(s.versionedConflicts.value).toEqual([])
    const unlockP = s.unlockWithDek(dek2) // 解锁翻转 unlocked 后 reload 排在陈旧任务之后
    await vi.waitFor(() => expect(s.locked.value).toBe(false))
    release()
    await Promise.allSettled([p1, p2])
    await unlockP
    expect(ledgerSetCalls).toBe(1) // 陈旧任务 p2 已丢弃：未写盘
    expect(s.versionedConflicts.value.map((e) => e.record.id)).toEqual(['c1']) // 盘面保持锁定前持久化 c1
  })

  it('回声竞态：自写账本在途时 vault 回声触发 reload，串行排在 save 之后不覆盖新镜像（Issue 1）', async () => {
    const adapter = createMemoryStorage()
    let notify: (p: { vault?: boolean; settings?: boolean; secretBag?: boolean; versionedConflicts?: boolean }) => void = () => {}
    const s = createVueStore(adapter, { registerSync: (cb) => { notify = cb }, selfWriteSuppressMs: 0 })
    await s.initStore()
    s.registerStorageSync()
    await s.addVersionedConflictsOp('s1', [vRecord('c1')])
    const origSet = adapter.set.bind(adapter)
    let started!: () => void
    const startedP = new Promise<void>((r) => { started = r })
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    let armed = true
    adapter.set = vi.fn(async (key, val) => {
      if (key === VERSIONED_CONFLICTS_KEY && armed) {
        armed = false
        started()
        await gate
      }
      return origSet(key, val)
    })
    const addP = s.addVersionedConflictsOp('s1', [vRecord('c2')]) // ref 已 c2，写盘在途阻塞（盘面仍 c1）
    await startedP
    notify({ vault: true, versionedConflicts: true }) // 自身写 vault 回声触发 reload（supressMs=0 不抑制）
    release()
    await addP
    await new Promise((r) => setTimeout(r, 0))
    // 若 reload 未串行/未拒绝陈旧快照，会用旧盘面 c1 覆盖内存；正确结果 c2 且盘面一致
    expect(s.versionedConflicts.value.map((e) => e.record.id)).toEqual(['c2'])
    expect((await loadVersionedConflictEntries(adapter)).map((e) => e.record.id)).toEqual(['c2'])
  })

  it('自写回声抑制：自写窗口内的 versionedConflicts 通知直接跳过 reload（不读盘覆盖内存）', async () => {
    const adapter = createMemoryStorage()
    let notify: (p: { versionedConflicts?: boolean }) => void = () => {}
    const s = createVueStore(adapter, { registerSync: (cb) => { notify = cb }, selfWriteSuppressMs: 60_000 })
    await s.initStore()
    s.registerStorageSync()
    await s.addVersionedConflictsOp('s1', [vRecord('c1')])
    // 模拟盘面为旧快照 + 自写窗口内回声通知
    await adapter.set(VERSIONED_CONFLICTS_KEY, JSON.stringify([{ sourceId: 's1', record: vRecord('old') }]))
    const getSpy = vi.spyOn(adapter, 'get')
    notify({ versionedConflicts: true })
    await new Promise((r) => setTimeout(r, 0))
    expect(getSpy).not.toHaveBeenCalled() // 窗口内视为自身回声跳过
    expect(s.versionedConflicts.value.map((e) => e.record.id)).toEqual(['c1'])
  })

  it('prune 落盘失败回滚在当前 ref 上做逆操作：等待写盘期间并发 add 的新镜像保留（Issue 3）', async () => {
    const adapter = createMemoryStorage()
    const s = createVueStore(adapter)
    await s.initStore()
    await s.addVersionedConflictsOp('s1', [vRecord('c1')])
    const origSet = adapter.set.bind(adapter)
    let started!: () => void
    const startedP = new Promise<void>((r) => { started = r })
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    let armed = true
    adapter.set = vi.fn(async (key, val) => {
      if (key === VERSIONED_CONFLICTS_KEY && armed) {
        armed = false
        started()
        await gate
        throw new Error('disk full')
      }
      return origSet(key, val)
    })
    const pruneP = s.pruneVersionedConflictsOp(null) // ref 同步清空，写盘在途阻塞
    await startedP
    const addP = s.addVersionedConflictsOp('s1', [vRecord('c2')]) // 等待写盘期间连发：ref=[c2]
    expect(s.versionedConflicts.value.map((e) => e.record.id)).toEqual(['c2'])
    release()
    await expect(pruneP).rejects.toThrow('disk full')
    await addP
    // prune 失败逆操作把被移除的 c1 补回 current([c2])：c1/c2 均在（旧实现恢复 prev 引用会丢 c2）
    expect(s.versionedConflicts.value.map((e) => e.record.id)).toEqual(['c1', 'c2'])
    expect((await loadVersionedConflictEntries(adapter)).map((e) => e.record.id)).toEqual(['c1', 'c2'])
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
  leaseState: {
    busy: boolean
    unavailable: boolean
    acquireThrows: boolean
    availabilityThrows: boolean
    leaseFactoryThrows: boolean
    availableHandleWhenUnavailable: boolean
  }
}

async function makeDevice(opts: {
  id: string
  shared: FakeSyncStore
  entries: OtpEntry[]
  contentHash?: Map<string, string>
  /** 按源 id 分命名空间（默认全部走 shared；切换 primary 测试用） */
  storeForSource?: Record<string, FakeSyncStore>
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
  const leaseState = {
    busy: false,
    unavailable: false,
    acquireThrows: false,
    availabilityThrows: false,
    leaseFactoryThrows: false,
    availableHandleWhenUnavailable: false,
  }
  const lease: SyncLease = {
    acquire: async () => {
      if (leaseState.acquireThrows) throw new Error('IPC acquire failed')
      if (leaseState.busy) return null
      if (leaseState.unavailable && !leaseState.availableHandleWhenUnavailable) return null
      return { release: async () => {} }
    },
    isAvailable: () => {
      if (leaseState.availabilityThrows) throw new Error('IPC availability failed')
      return !leaseState.unavailable
    },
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
    makeSyncStore: (_cred, sourceId) => opts.storeForSource?.[sourceId ?? 's1'] ?? opts.shared,
    makeSyncLease: () => {
      if (leaseState.leaseFactoryThrows) throw new Error('IPC lease factory failed')
      return lease
    },
  }
  const runner = createCloudSyncRunnerForStore(store, adapter, o)
  return { adapter, store, runner, onConflicts, onVersionedConflicts, conflictCounts, leaseState }
}

beforeEach(() => {
  mockState.backend = () => fakeBackend()
})

async function seedConflict(extra: { storeForSource?: Record<string, FakeSyncStore> } = {}) {
  const shared = extra.storeForSource?.['s1'] ?? fakeSyncStore()
  const initial = [otpEntry('a', { label: 'A' })]
  const storeForSource = extra.storeForSource
  const a = await makeDevice({ id: 'dev-a', shared, entries: initial, ...(storeForSource ? { storeForSource } : {}) })
  await a.runner.run('auto')
  expect(a.onVersionedConflicts).toHaveBeenLastCalledWith([], 's1')
  const b = await makeDevice({ id: 'dev-b', shared, entries: initial, ...(storeForSource ? { storeForSource } : {}) })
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
  it('冲突入账镜像；裁决（改选另一方）更新 vault/workingMeta/账本，下一轮同步提交 resolved 元数据', async () => {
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

  it('解决器边界：租约占用保留条目；state 无此冲突/源不再 active → 报不存在并丢弃幽灵条目', async () => {
    const { a, conflict } = await seedConflict()
    // 租约被占用（busy）
    a.leaseState.busy = true
    await expect(a.store.resolveVersionedConflictOp(conflict.id, 0)).rejects.toThrow('另一上下文正在同步，请稍后重试')
    expect(a.store.versionedConflictCount.value).toBe(1)
    a.leaseState.busy = false
    // 账本含 state 中不存在的冲突 id（ghost）：解决器加载 state 后判不存在 → 报错且镜像丢弃幽灵条目
    const ghost = vRecord('ghost')
    await a.store.addVersionedConflictsOp('s1', [conflict, ghost])
    await expect(a.store.resolveVersionedConflictOp('ghost', 0)).rejects.toThrow('版本化冲突不存在')
    expect(a.store.versionedConflicts.value.map((e) => e.record.id)).toEqual([conflict.id])
    expect(a.store.versionedConflictCount.value).toBe(1)
    // 源不再 active（被移除）：同样按「不存在」丢弃旧源条目
    await saveSources(a.adapter, [])
    await expect(a.store.resolveVersionedConflictOp(conflict.id, 0)).rejects.toThrow('版本化冲突不存在')
    expect(a.store.versionedConflicts.value).toEqual([])
    expect(a.store.versionedConflictCount.value).toBe(0)
  })

  it('瞬时租约 IPC/凭据空窗/源列表损坏不清空冲突镜像：acquire 抛错 / isAvailable 抛错 / 凭据缓存空 / 坏 JSON 均跳过 prune', { timeout: 45_000 }, async () => {
    // acquire 抛错（租约 IPC 瞬时失败）：不当作失活，保留镜像
    {
      const { a } = await seedConflict()
      a.leaseState.acquireThrows = true
      await a.runner.run('auto')
      expect(a.store.versionedConflictCount.value).toBe(1)
      expect(a.store.versionedConflicts.value[0]!.sourceId).toBe('s1')
    }
    // isAvailable 抛错（瞬时 IPC 失败）：不当作失活，保留镜像
    {
      const { a } = await seedConflict()
      a.leaseState.availabilityThrows = true
      await a.runner.run('auto')
      expect(a.store.versionedConflictCount.value).toBe(1)
      expect(a.store.versionedConflicts.value[0]!.sourceId).toBe('s1')
    }
    // 凭据缓存暂空（锁定/刷新窗口）：不当作失活，保留镜像
    {
      const { a } = await seedConflict()
      a.store.credsCache.value = {}
      await a.runner.run('auto')
      expect(a.store.versionedConflictCount.value).toBe(1)
      expect(a.store.versionedConflicts.value[0]!.sourceId).toBe('s1')
    }
    // 源列表 JSON 损坏：loadSourcesStrict 上抛 → unknown，保留镜像不误清
    {
      const { a } = await seedConflict()
      const origGet = a.adapter.get.bind(a.adapter)
      a.adapter.get = vi.fn(async (key: string) => {
        if (key === 'backupSources') return '{corrupted-json'
        return origGet(key)
      })
      await a.runner.run('auto')
      expect(a.store.versionedConflictCount.value).toBe(1)
      expect(a.store.versionedConflicts.value[0]!.sourceId).toBe('s1')
      a.adapter.get = origGet
    }
    // 租约工厂抛错（IPC 瞬时失败）：同样不当作失活，保留镜像
    {
      const { a } = await seedConflict()
      a.leaseState.leaseFactoryThrows = true
      await a.runner.run('auto')
      expect(a.store.versionedConflictCount.value).toBe(1)
      expect(a.store.versionedConflicts.value[0]!.sourceId).toBe('s1')
    }
    // isAvailable 抛错 + busy（acquire 返回 null 后可用性不可判定）：保留镜像
    {
      const { a } = await seedConflict()
      a.leaseState.busy = true
      a.leaseState.availabilityThrows = true
      await a.runner.run('auto')
      expect(a.store.versionedConflictCount.value).toBe(1)
      expect(a.store.versionedConflicts.value[0]!.sourceId).toBe('s1')
    }
    // 读取源列表抛错（存储 IPC 瞬时失败）：严格读取 → unknown，保留镜像不误清
    {
      const { a } = await seedConflict()
      const origGet = a.adapter.get.bind(a.adapter)
      a.adapter.get = vi.fn(async (key: string) => {
        if (key === 'backupSources') throw new Error('IPC sources failed')
        return origGet(key)
      })
      await a.runner.run('auto')
      expect(a.store.versionedConflictCount.value).toBe(1)
      expect(a.store.versionedConflicts.value[0]!.sourceId).toBe('s1')
      a.adapter.get = origGet
    }
    // 拿到句柄但 isAvailable=false（明确不可用，回退 legacy）：视为失活并回收镜像
    {
      const { a } = await seedConflict()
      a.leaseState.unavailable = true
      a.leaseState.availableHandleWhenUnavailable = true
      await a.runner.run('auto')
      expect(a.store.versionedConflictCount.value).toBe(0)
      expect(a.store.versionedConflicts.value).toEqual([])
    }
  })

  it('解决器瞬时故障不丢弃账本条目：acquire/isAvailable/租约工厂抛错、凭据暂缺报可重试错误，恢复后正常裁决', async () => {
    const { a, conflict } = await seedConflict()
    a.leaseState.acquireThrows = true
    await expect(a.store.resolveVersionedConflictOp(conflict.id, 0)).rejects.toThrow('同步租约暂时不可用，请稍后重试')
    expect(a.store.versionedConflictCount.value).toBe(1)
    a.leaseState.acquireThrows = false
    a.leaseState.availabilityThrows = true
    await expect(a.store.resolveVersionedConflictOp(conflict.id, 0)).rejects.toThrow('同步租约暂时不可用，请稍后重试')
    expect(a.store.versionedConflictCount.value).toBe(1)
    // acquire 返回 null 且可用性抛错（不可判定）：同样可重试不丢条目
    a.leaseState.busy = true
    await expect(a.store.resolveVersionedConflictOp(conflict.id, 0)).rejects.toThrow('同步租约暂时不可用，请稍后重试')
    expect(a.store.versionedConflictCount.value).toBe(1)
    a.leaseState.busy = false
    a.leaseState.availabilityThrows = false
    a.leaseState.leaseFactoryThrows = true
    await expect(a.store.resolveVersionedConflictOp(conflict.id, 0)).rejects.toThrow('同步租约暂时不可用，请稍后重试')
    expect(a.store.versionedConflictCount.value).toBe(1)
    a.leaseState.leaseFactoryThrows = false
    const creds = a.store.credsCache.value
    a.store.credsCache.value = {}
    await expect(a.store.resolveVersionedConflictOp(conflict.id, 0)).rejects.toThrow('云源凭据暂不可用，请稍后重试')
    expect(a.store.versionedConflictCount.value).toBe(1)
    a.store.credsCache.value = creds
    // 读取源列表抛错（存储 IPC 瞬时失败）：上抛可重试错误，不按不存在丢弃条目
    const origGet = a.adapter.get.bind(a.adapter)
    a.adapter.get = vi.fn(async (key: string) => {
      if (key === 'backupSources') throw new Error('IPC sources failed')
      return origGet(key)
    })
    await expect(a.store.resolveVersionedConflictOp(conflict.id, 0)).rejects.toThrow('IPC sources failed')
    expect(a.store.versionedConflictCount.value).toBe(1)
    // 源列表 JSON 损坏：上抛损坏错误（可重试），不按不存在丢弃条目
    a.adapter.get = vi.fn(async (key: string) => {
      if (key === 'backupSources') return '{broken'
      return origGet(key)
    })
    await expect(a.store.resolveVersionedConflictOp(conflict.id, 0)).rejects.toThrow('备份源列表损坏：JSON 无法解析')
    expect(a.store.versionedConflictCount.value).toBe(1)
    a.adapter.get = origGet
    // 恢复后按胜者侧确认裁决成功并移除镜像
    await a.store.resolveVersionedConflictOp(conflict.id, conflict.winner)
    expect(a.store.versionedConflictCount.value).toBe(0)
    expect(a.store.versionedConflicts.value).toEqual([])
  })

  it('解决器明确不可用（isAvailable=false）按源失活报不存在并丢弃条目', { timeout: 20_000 }, async () => {
    // acquire 返回 null 且 isAvailable=false（明确回退 legacy）
    {
      const { a, conflict } = await seedConflict()
      a.leaseState.unavailable = true
      await expect(a.store.resolveVersionedConflictOp(conflict.id, 0)).rejects.toThrow('版本化冲突不存在')
      expect(a.store.versionedConflictCount.value).toBe(0)
    }
    // 取得句柄但 isAvailable=false（静态降级租约）
    {
      const { a, conflict } = await seedConflict()
      a.leaseState.unavailable = true
      a.leaseState.availableHandleWhenUnavailable = true
      await expect(a.store.resolveVersionedConflictOp(conflict.id, 0)).rejects.toThrow('版本化冲突不存在')
      expect(a.store.versionedConflictCount.value).toBe(0)
    }
  })

  it('宿主镜像回收①：移除源 / 改 keep 回退 legacy 后旧源条目清除且计数归零', async () => {
    // ① 移除源（active v2 primary = null → 清空全部）
    {
      const { a } = await seedConflict()
      await saveSources(a.adapter, [])
      await a.runner.run('auto')
      expect(a.store.versionedConflicts.value).toEqual([])
      expect(a.store.versionedConflictCount.value).toBe(0)
      expect(a.onConflicts).toHaveBeenLastCalledWith(0)
    }
    // ② 改 keep（不再 v2 候选，本轮回退旧同步路径）→ 旧条目回收
    {
      const { a } = await seedConflict()
      await saveSources(a.adapter, [src('s1', { retention: { type: 'keep', n: 2 } })])
      await a.runner.run('auto')
      expect(a.store.versionedConflicts.value).toEqual([])
      expect(a.store.versionedConflictCount.value).toBe(0)
      expect(a.onConflicts).toHaveBeenLastCalledWith(0)
    }
  })

  it('宿主镜像回收②：切换 primary 保留新源回收旧源；租约不可用回退 legacy 同样回收', async () => {
    // ③ 切换 primary s1→s2：仅保留当前活跃源 s2（旧 s1 条目清除）
    {
      const storeForSource = { s1: fakeSyncStore(), s2: fakeSyncStore() }
      const { a } = await seedConflict({ storeForSource })
      expect(a.store.versionedConflictCount.value).toBe(1)
      await saveSources(a.adapter, [src('s2'), src('s1', { role: 'replica' })]) // 归一后首个启用源为 primary（s2）
      a.store.credsCache.value = { s1: WEBDAV_CRED, s2: WEBDAV_CRED }
      await a.runner.run('auto')
      expect(a.store.versionedConflicts.value).toEqual([])
      expect(a.store.versionedConflictCount.value).toBe(0)
      expect(a.onConflicts).toHaveBeenLastCalledWith(0)
      expect(a.onVersionedConflicts).toHaveBeenLastCalledWith([], 's2')
    }
    // ④ 租约后端不可用（acquire null 且 isAvailable=false → 本轮回退 legacy）：不视 primary 活跃，回收条目
    {
      const { a } = await seedConflict()
      expect(a.store.versionedConflictCount.value).toBe(1)
      a.leaseState.unavailable = true
      await a.runner.run('auto')
      expect(a.store.versionedConflicts.value).toEqual([])
      expect(a.store.versionedConflictCount.value).toBe(0)
      expect(a.onConflicts).toHaveBeenLastCalledWith(0)
    }
  })

  it('runVersionedManual 前置 prune 与传入草稿 pairs 一致：未保存 primary 切换不按持久化旧源误清（观察项）', async () => {
    const { a, conflict } = await seedConflict()
    // 持久化源切到 s2（s1 降 replica），但卡内草稿未保存仍选 s1 为 primary
    await saveSources(a.adapter, [src('s2'), src('s1', { role: 'replica' })])
    a.store.credsCache.value = { s1: WEBDAV_CRED, s2: WEBDAV_CRED }
    a.leaseState.busy = true // 本轮 manual 走 busy：若误按持久化 s2 前置 prune，s1 条目会被误清且不回填
    await expect(a.runner.runVersionedManual([
      { source: src('s1'), cred: WEBDAV_CRED },
    ])).resolves.toEqual({ ok: false, reason: 'busy' })
    expect(a.store.versionedConflicts.value.map((e) => e.sourceId)).toEqual(['s1'])
    expect(a.store.versionedConflictCount.value).toBe(1)
    expect(a.store.versionedConflicts.value[0]!.record.id).toBe(conflict.id)
  })

  it('两段持久化失败回滚：state 落盘失败 → vault 回滚到裁决前旧态，账本条目保留可重试', async () => {
    const { a, conflict } = await seedConflict()
    const pick: 0 | 1 = conflict.winner === 0 ? 1 : 0
    const expected = conflict.sides[pick]!.value as string
    const before = a.store.vault.entries.find((e) => e.uuid === 'a')!.label
    expect(expected).not.toBe(before)
    const origSet = a.adapter.set.bind(a.adapter)
    let failOnce = true
    a.adapter.set = vi.fn(async (key, val) => {
      if (key === VERSIONED_SYNC_STATE_KEY && failOnce) {
        failOnce = false
        throw new Error('disk full')
      }
      return origSet(key, val)
    })
    await expect(a.store.resolveVersionedConflictOp(conflict.id, pick, 's1')).rejects.toThrow('disk full')
    expect(a.store.vault.entries.find((e) => e.uuid === 'a')!.label).toBe(before) // vault 回滚
    expect(a.store.versionedConflictCount.value).toBe(1)
    const state = await loadVersionedSyncState(a.adapter, 's1', createRevSeal(a.store))
    expect(state.workingMeta.conflicts.find((c) => c.id === conflict.id)!.resolved).toBe(false)
    a.adapter.set = origSet
    // 重试成功
    await a.store.resolveVersionedConflictOp(conflict.id, pick, 's1')
    expect(a.store.versionedConflictCount.value).toBe(0)
    expect(a.store.vault.entries.find((e) => e.uuid === 'a')!.label).toBe(expected)
  })

  it('runVersionedManual 草稿无可用 primary：跳过前置 prune，不清持久化 primary 账本（Low 2）', async () => {
    const { a, conflict } = await seedConflict()
    await expect(a.runner.runVersionedManual([])).resolves.toBeNull()
    expect(a.store.versionedConflictCount.value).toBe(1)
    expect(a.store.versionedConflicts.value[0]!.record.id).toBe(conflict.id)
  })

  it('两段持久化失败定向补偿：state 落盘失败期间其它条目并发 commit 保留，仅目标字段回退（Issue 2）', async () => {
    const { a, conflict } = await seedConflict()
    await a.store.addEntryOp(otpEntry('c', { label: 'C' }))
    const pick: 0 | 1 = conflict.winner === 0 ? 1 : 0
    const expected = conflict.sides[pick]!.value as string
    const beforeLabel = a.store.vault.entries.find((e) => e.uuid === 'a')!.label
    expect(expected).not.toBe(beforeLabel)
    const origSet = a.adapter.set.bind(a.adapter)
    let started!: () => void
    const startedP = new Promise<void>((r) => { started = r })
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    let armed = true
    a.adapter.set = vi.fn(async (key, val) => {
      if (key === VERSIONED_SYNC_STATE_KEY && armed) {
        armed = false
        started()
        await gate
        throw new Error('disk full')
      }
      return origSet(key, val)
    })
    const p = a.store.resolveVersionedConflictOp(conflict.id, pick, 's1')
    await startedP
    await a.store.updateEntryOp('c', { note: 'concurrent-commit' }) // state 落盘等待期间其它 commit
    release()
    await expect(p).rejects.toThrow('disk full')
    // 定向补偿：其它条目 c 的并发 commit 保留（旧整库 prevVault 回滚会抹掉）；目标 a 字段回到裁决前
    expect(a.store.vault.entries.find((e) => e.uuid === 'c')!.note).toBe('concurrent-commit')
    expect(a.store.vault.entries.find((e) => e.uuid === 'a')!.label).toBe(beforeLabel)
    expect(a.store.versionedConflictCount.value).toBe(1)
    // 重试成功且保留并发 commit
    await a.store.resolveVersionedConflictOp(conflict.id, pick, 's1')
    expect(a.store.vault.entries.find((e) => e.uuid === 'a')!.label).toBe(expected)
    expect(a.store.vault.entries.find((e) => e.uuid === 'c')!.note).toBe('concurrent-commit')
  })

  it('两段持久化失败定向补偿：目标字段已被并发 commit 再改 → 补偿不回滚该字段（保留后续改动）', async () => {
    const { a, conflict } = await seedConflict()
    const pick: 0 | 1 = conflict.winner === 0 ? 1 : 0
    const origSet = a.adapter.set.bind(a.adapter)
    let started!: () => void
    const startedP = new Promise<void>((r) => { started = r })
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    let armed = true
    a.adapter.set = vi.fn(async (key, val) => {
      if (key === VERSIONED_SYNC_STATE_KEY && armed) {
        armed = false
        started()
        await gate
        throw new Error('disk full')
      }
      return origSet(key, val)
    })
    const p = a.store.resolveVersionedConflictOp(conflict.id, pick, 's1')
    await startedP
    await a.store.updateEntryOp('a', { label: 'later-change' })
    release()
    await expect(p).rejects.toThrow('disk full')
    expect(a.store.vault.entries.find((e) => e.uuid === 'a')!.label).toBe('later-change')
    expect(a.store.versionedConflictCount.value).toBe(1)
  })

  it('并发裁决（legacy + v2）经 store 提交队列基于实时 vault 计算，互不覆盖', async () => {
    const { a, conflict } = await seedConflict()
    await a.store.addEntryOp(otpEntry('b', { label: 'B' }))
    await a.store.addEntryOp(otpEntry('c', { label: 'C' }))
    await a.store.addMergeConflictsOp([{
      entryId: 'b', issuer: 'GitHub', label: 'B',
      ours: otpEntry('b', { label: 'legacy-ours' }),
      theirs: otpEntry('b', { label: 'theirs' }),
      base: otpEntry('b', { label: 'B' }),
    }])
    const pick: 0 | 1 = conflict.winner === 0 ? 1 : 0
    const expected = conflict.sides[pick]!.value as string
    // 门控首个 vault 写盘：让队列停在首个 commit 的 save 阶段，legacy 与 v2 裁决依次排队
    const origSet = a.adapter.set.bind(a.adapter)
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    let armed = true
    a.adapter.set = vi.fn(async (key, val) => {
      if (key === VAULT_KEY && armed) {
        armed = false
        await gate
      }
      return origSet(key, val)
    })
    const holder = a.store.updateEntryOp('c', { note: 'holder' })
    await Promise.resolve()
    await Promise.resolve()
    const legacy = a.store.resolveMergeConflictOp('b', 'ours')
    // 包装 store.commit 观测 v2 解决器已把 commit 任务排入队列（在首个阻塞写释放之前）
    let v2CommitCalled = false
    const origCommit = a.store.commit
    ;(a.store as unknown as { commit: typeof origCommit }).commit = (fn) => {
      v2CommitCalled = true
      return origCommit(fn)
    }
    const v2 = a.store.resolveVersionedConflictOp(conflict.id, pick, 's1')
    await vi.waitFor(() => expect(v2CommitCalled).toBe(true))
    release()
    await Promise.all([holder, legacy, v2])
    const entryOf = (uuid: string): OtpEntry => a.store.vault.entries.find((e) => e.uuid === uuid)!
    expect(entryOf('c').note).toBe('holder') // 首个 commit 改动保留
    expect(entryOf('b').label).toBe('legacy-ours') // legacy 裁决改动保留（不被旧快照覆盖）
    expect(entryOf('a').label).toBe(expected) // v2 裁决生效
    expect(a.store.versionedConflictCount.value).toBe(0)
    expect(a.store.conflictCount.value).toBe(0)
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
    expect(resolveVersionedConflictOp).toHaveBeenCalledWith('c1', 1, 's1')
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

  it('CloudCard：已裁决镜像记录不计入合计/不渲染 v2 列表（legacy-only 仍正常，无空 legacy ul）', async () => {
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

  it('CloudCard：v2-only 渲染字段级列表并带 subtitle，不输出空 legacy ul（Minor 3）', async () => {
    const { store } = fakeCloudStore({ versioned: [{ sourceId: 's1', record: vRecord('c1') }] })
    const w = await mountCard(store)
    expect(w.find('ul.conflict-list').exists()).toBe(false)
    expect(w.findComponent(MergeConflictList).exists()).toBe(false)
    expect(w.findComponent(VersionedConflictList).exists()).toBe(true)
    expect(w.find('.conflict-subtitle').text()).toBe('字段级冲突')
  })

  it('CloudCard：legacy 与 v2 列表共用 in-flight 禁用（一侧裁决在途时另一侧按钮全禁用）（Important 3）', async () => {
    const { store, resolveVersionedConflictOp } = fakeCloudStore({
      legacy: [legacyConflict('e1')],
      versioned: [{ sourceId: 's1', record: vRecord('c1') }],
    })
    let release!: () => void
    const pending = new Promise<void>((r) => { release = r })
    resolveVersionedConflictOp.mockImplementation(() => pending)
    const w = await mountCard(store)
    await w.findAll('button.versioned-conflict-pick')[0]!.trigger('click')
    await flushPromises()
    // v2 裁决在途：两列表全部按钮禁用
    for (const b of w.findAll('button.conflict-pick')) expect(b.attributes('disabled')).toBeDefined()
    for (const b of w.findAll('button.versioned-conflict-pick')) expect(b.attributes('disabled')).toBeDefined()
    release()
    await flushPromises()
    for (const b of w.findAll('button.conflict-pick')) expect(b.attributes('disabled')).toBeUndefined()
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
