/**
 * extension store 注册层单测（审查 I7）：chrome.storage.onChanged → registerStorageSync
 * payload 映射的透传验证 + 冲突裁决 badge 即时对账。chrome.storage.local / onChanged /
 * runtime.sendMessage / action.setBadgeText 以内存实现注入 globalThis.chrome（P0 起经公共
 * fixture test/helpers/chromeShim.ts，沿用原 installChrome 语义）：
 * - secretBag 键变更 → 透传触发 ui store 的 reloadBagFromDisk（跨上下文保管区感知）
 * - 仅 vault/settings 键变更 → 不触碰 bag（credsCache 不被无谓重读）
 * - area !== 'local'（如 session 区 DEK 写入）→ 整体忽略
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sealSecretBag, SECRET_BAG_KEY, VERSIONED_CONFLICTS_KEY, type CloudCred, type ConflictRecord, type EntryConflict, type OtpEntry } from '@totp/core'
import { createExtensionStore } from '../src/store'
import { installChromeShim } from './helpers/chromeShim'

// ext 是模块导入期快照，逐用例 globalThis.chrome 注入需经惰性桥透传（批⑧ Task 10，见 helper 注释）
vi.mock('../src/extApi', async () => (await import('./helpers/extApiMock')).extApiMock())

/** chrome.storage/local + onChanged + runtime + badge 内存实现注入；data 直读写，onChanged 经 emit 手动派发 */
function installChrome() {
  return installChromeShim()
}

const WEBDAV: CloudCred = { backend: 'webdav', serverUrl: 'https://d.example', username: 'u', password: 'p' }
const GIST: CloudCred = { backend: 'gist', token: 't', gistId: 'g' }

function flush(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0))
}

/** 多拍静置：忽略类断言前给 reload 的 crypto 异步链路充分时间被证明「未发生」 */
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0))
}

beforeEach(() => {
  delete (globalThis as unknown as { chrome?: unknown }).chrome
})

describe('extension store op 导出（Tag 13 换名收口）', () => {
  it('导出 addTagOp/renameTagOp/removeTagOp', async () => {
    const ops = await import('../src/store')
    expect(typeof ops.addTagOp).toBe('function')
    expect(typeof ops.renameTagOp).toBe('function')
    expect(typeof ops.removeTagOp).toBe('function')
  })
})

describe('extension store registerSync 映射（审查 I7）', () => {
  it('onChanged 含 secretBag 键 → 透传触发 reloadBagFromDisk，credsCache 前进到远端内容', async () => {
    const c = installChrome()
    const s = createExtensionStore('test', { selfWriteSuppressMs: 0 }) // 注入 0：远端通知即时生效（否则自写回声窗口吞掉测试内紧随的 emit）
    await s.initStore()
    s.registerStorageSync()
    await s.enableEncryption('masterpw')
    await s.saveSourceCredOp('src-1', WEBDAV)
    expect(s.credsCache.value['src-1']).toEqual(WEBDAV)

    // 模拟另一上下文（popup/options）写保管区：以同 DEK 封存含 src-2 的新 bag 落盘
    const dek = s.getCurrentDek()!
    c.local.data[SECRET_BAG_KEY] = await sealSecretBag(dek, { backupPassword: '', creds: { 'src-1': WEBDAV, 'src-2': GIST } })
    c.emit({ secretBag: { newValue: '...' } })
    await vi.waitFor(() => expect(s.credsCache.value['src-2']).toEqual(GIST)) // 远端变更已感知（轮询等 crypto 链路）
  })

  it('仅 vault/settings 键变更 → 不触碰 bag；session 区变更 → 整体忽略', async () => {
    const c = installChrome()
    const s = createExtensionStore('test', { selfWriteSuppressMs: 0 })
    await s.initStore()
    s.registerStorageSync()
    await s.enableEncryption('masterpw')
    await s.saveSourceCredOp('src-1', WEBDAV)
    const dek = s.getCurrentDek()!
    c.local.data[SECRET_BAG_KEY] = await sealSecretBag(dek, { backupPassword: '', creds: { 'src-2': GIST } })

    // vault/settings 通知不触发 bag 重读
    c.emit({ vault: { newValue: '...' }, settings: { newValue: '...' } })
    await settle()
    expect(s.credsCache.value['src-2']).toBeUndefined()

    // 非 local 区（如 session 区 DEK 写入派发的 onChanged）整体忽略
    c.emit({ secretBag: { newValue: '...' } }, 'session')
    await settle()
    expect(s.credsCache.value['src-2']).toBeUndefined()
  })

  it('锁定态远端 bag 变更被忽略（reloadBagFromDisk 守护），credsCache 保持锁定空态', async () => {
    const c = installChrome()
    const s = createExtensionStore('test')
    await s.initStore()
    s.registerStorageSync()
    await s.enableEncryption('masterpw')
    const dek = s.getCurrentDek()!
    s.lock()
    c.local.data[SECRET_BAG_KEY] = await sealSecretBag(dek, { backupPassword: '', creds: { 'src-2': GIST } })
    c.emit({ secretBag: { newValue: '...' } })
    await settle()
    expect(s.locked.value).toBe(true)
    expect(s.credsCache.value).toEqual({})
  })

  it('versionedMergeConflicts / vault 键变更 → 重载 v2 冲突镜像（多上下文刷新，Minor 5）', async () => {
    const c = installChrome()
    const s = createExtensionStore('test', { selfWriteSuppressMs: 0 })
    await s.initStore() // 明文库：账本 sealWithDek→null 回落明文
    s.registerStorageSync()
    expect(s.versionedConflictCount.value).toBe(0)
    const rec: ConflictRecord = {
      id: 'vc-remote', kind: 'entry', targetId: 'e1', field: 'label', base: 'base',
      sides: [
        { value: 'a', stamp: { logicalTime: 1, deviceId: 'dev-a' } },
        { value: 'b', stamp: { logicalTime: 2, deviceId: 'dev-b' } },
      ],
      winner: 1, resolved: false, resolvedStamp: null,
    }
    // 另一上下文写入账本 → 本上下文重载并刷新计数/列表
    c.local.data[VERSIONED_CONFLICTS_KEY] = JSON.stringify([{ sourceId: 's1', record: rec }])
    c.emit({ [VERSIONED_CONFLICTS_KEY]: { newValue: '...' } })
    await vi.waitFor(() => expect(s.versionedConflictCount.value).toBe(1))
    expect(s.versionedConflicts.value[0]!.sourceId).toBe('s1')
    // 仅 vault 键变更（解决器先写 vault 再落账本）同样触发重载
    c.local.data[VERSIONED_CONFLICTS_KEY] = JSON.stringify([])
    c.emit({ vault: { newValue: '...' } })
    await vi.waitFor(() => expect(s.versionedConflictCount.value).toBe(0))
  })
})

const entry = (uuid: string, marker: string): OtpEntry => ({
  uuid, label: marker, issuer: 'GitHub', secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30,
  type: 'totp', order: 0, tagIds: [], createdAt: 1, updatedAt: 2,
})

const conflict = (entryId: string): EntryConflict => ({
  entryId,
  issuer: 'GitHub',
  label: `label-${entryId}`,
  ours: entry(entryId, `ours-${entryId}`),
  theirs: entry(entryId, `theirs-${entryId}`),
  base: entry(entryId, `base-${entryId}`),
})

describe('extension store 冲突裁决 badge 即时对账（badge 滞后修复）', () => {
  it('resolveMergeConflictOp 成功 → cloudConflictCount 持久键与 action badge 立即按新计数更新（非零保持「!」，清零清空）', async () => {
    const c = installChrome()
    const s = createExtensionStore('test')
    await s.initStore()
    await s.enableEncryption('masterpw')
    await s.addEntryOp(entry('e1', 'A'))
    await s.addMergeConflictsOp([conflict('e1'), conflict('e2')])

    await s.resolveMergeConflictOp('e1', 'ours') // 裁决一条：剩 1 条 → badge 保持「!」，持久键同步
    expect(c.setBadgeText).toHaveBeenLastCalledWith({ text: '!' })
    await vi.waitFor(() => expect(c.local.data['cloudConflictCount']).toBe('1'))

    await s.resolveMergeConflictOp('e2', 'theirs') // 裁决最后一条：清零 → 立即清 badge（无需等下轮同步/重开 options）
    expect(c.setBadgeText).toHaveBeenLastCalledWith({ text: '' })
    await vi.waitFor(() => expect(c.local.data['cloudConflictCount']).toBe('0'))
    expect(s.conflictCount.value).toBe(0)
  })

  it('resolveVersionedConflictOp 成功 → 移除镜像条目，cloudConflictCount/badge 按 legacy+v2 合计即时更新', async () => {
    const c = installChrome()
    const s = createExtensionStore('test')
    await s.initStore()
    await s.enableEncryption('masterpw')
    await s.addMergeConflictsOp([conflict('e1')])
    const vRec = (id: string): ConflictRecord => ({
      id, kind: 'entry', targetId: 'e1', field: 'label', base: 'base',
      sides: [
        { value: 'a', stamp: { logicalTime: 1, deviceId: 'dev-a' } },
        { value: 'b', stamp: { logicalTime: 2, deviceId: 'dev-b' } },
      ],
      winner: 1, resolved: false, resolvedStamp: null,
    })
    await s.addVersionedConflictsOp('s1', [vRec('vc1'), vRec('vc2')])
    expect(s.conflictCount.value).toBe(1) // legacy 独立计数
    expect(s.versionedConflictCount.value).toBe(2)
    const resolver = vi.fn(async () => {})
    s.setVersionedConflictResolver(resolver)
    await s.resolveVersionedConflictOp('vc1', 1)
    expect(resolver).toHaveBeenCalledWith('vc1', 1, 's1')
    expect(s.versionedConflictCount.value).toBe(1)
    await vi.waitFor(() => expect(c.local.data['cloudConflictCount']).toBe('2')) // legacy 1 + v2 1
    expect(c.setBadgeText).toHaveBeenLastCalledWith({ text: '!' })
    await s.resolveVersionedConflictOp('vc2', 0)
    await vi.waitFor(() => expect(c.local.data['cloudConflictCount']).toBe('1'))
    await s.resolveMergeConflictOp('e1', 'ours')
    await vi.waitFor(() => expect(c.local.data['cloudConflictCount']).toBe('0'))
    expect(c.setBadgeText).toHaveBeenLastCalledWith({ text: '' })
    expect(s.conflictCount.value).toBe(0)
    expect(s.versionedConflictCount.value).toBe(0)
  })
})

describe('sync-push 推送调度（scheduleSyncPush 三路径）与具名 commitSettings', () => {
  const spySendMessage = (c: ReturnType<typeof installChromeShim>) =>
    vi.spyOn(c.chrome.runtime as { sendMessage: (msg: unknown) => Promise<unknown> }, 'sendMessage')

  it('syncEnabled=false（默认）：写路径落盘但短路不发 sync-push', async () => {
    const c = installChrome()
    const s = createExtensionStore('test')
    await s.initStore()
    await s.enableEncryption('masterpw')
    const spy = spySendMessage(c)
    expect(s.settings.syncEnabled).toBe(false)
    await s.saveSourceCredOp('src-1', WEBDAV) // onCommitted → scheduleSyncPush 短路
    expect(spy).not.toHaveBeenCalled()
  })

  it('syncEnabled=true：onCommitted 立即发 {type:"sync-push"}（sendMessage reject 静默不冒泡）', async () => {
    const c = installChrome()
    const s = createExtensionStore('test')
    await s.initStore()
    await s.enableEncryption('masterpw')
    // 无 onMessage listener 时 shim 的 sendMessage 返回 rejected promise（Receiving end does not
    // exist，与 Chrome 一致）——.catch(() => {}) 必须吞掉，不得产生 unhandled rejection
    const spy = spySendMessage(c)
    s.settings.syncEnabled = true
    await s.saveSourceCredOp('src-1', WEBDAV)
    expect(spy).toHaveBeenCalledWith({ type: 'sync-push' })
  })

  it('扩展上下文失效（sendMessage 同步抛错）→ 吞掉不向上抛，写路径本身不受影响', async () => {
    const c = installChrome()
    const s = createExtensionStore('test')
    await s.initStore()
    await s.enableEncryption('masterpw')
    ;(c.chrome.runtime as { sendMessage: () => Promise<unknown> }).sendMessage = () => {
      throw new Error('Extension context invalidated')
    }
    s.settings.syncEnabled = true
    await expect(s.saveSourceCredOp('src-1', WEBDAV)).resolves.not.toThrow()
  })

  it('具名 commitSettings（popup 单例路径）：未初始化场景不可达不测；落盘后调度 sync-push', async () => {
    const c = installChrome()
    const ops = await import('../src/store')
    await ops.initStore()
    await ops.enableEncryption('masterpw')
    const spy = spySendMessage(c)
    ops.settings.syncEnabled = true
    await ops.commitSettings()
    expect(spy).toHaveBeenCalledWith({ type: 'sync-push' })
  })
})

describe('R16⑤ onPersistError 宿主接线（评审 A2 方案 a）', () => {
  it('saveVault 落盘失败 → onPersistError 收到错误，队列不传染（后续写恢复）', async () => {
    installChrome()
    const onPersistError = vi.fn()
    const { storageAdapter } = await import('../src/store')
    const s = createExtensionStore('test', { onPersistError })
    await s.initStore()
    await s.enableEncryption('masterpw')
    const err = new Error('quota exceeded')
    const spy = vi.spyOn(storageAdapter, 'set').mockRejectedValueOnce(err)
    await s.addTagOp('t1')
    await flush()
    expect(onPersistError).toHaveBeenCalledWith(err)
    // 队列不传染：恢复 adapter 后下一次写正常提交且不再上报
    spy.mockRestore()
    await s.addTagOp('t2')
    await flush()
    expect(onPersistError).toHaveBeenCalledTimes(1)
  })
})
