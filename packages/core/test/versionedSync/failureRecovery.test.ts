// packages/core/test/versionedSync/failureRecovery.test.ts
// Task 8：故障恢复 F-01..F-16、pull 模式与 pending 发布。
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OtpEntry, Tag, Vault } from '../../src/model'
import type { RevisionDoc, SyncStore, VersionedSyncState } from '../../src/sync/versioned/types'
import { VERSIONED_SYNC_STATE_KEY, saveVersionedSyncState } from '../../src/sync/versioned/stateStore'
import { VAULT_KEY } from '../../src/storage/vaultStore'
import { createBackupEnvelope } from '../../src/backup/envelope'
import { decodeRevisionDoc, encodeRevisionDoc, parseRef, serializeRef } from '../../src/sync/versioned/revisionDoc'
import { canonicalJson } from '../../src/cloud/canonical'
import { resolveConflict } from '../../src/sync/versioned/conflictResolution'
import { docMeta } from '../../src/sync/versioned/localCommit'
import { canonicalMeta, snapshotFromVault, stripVaultRev } from '../../src/sync/versioned/stamps'
import {
  createSyncEnv,
  edit,
  sync,
  converged,
  drain,
  type SyncEnv,
  type SyncPeer,
} from './helpers/syncFixture'
import {
  expectNoViolations,
  expectRevisionImmutable,
  expectZeroWrite,
  putCounts,
} from './helpers/webdavAssertions'
import { assertAllInvariants, type InvariantOptions } from './helpers/invariants'

const envs: SyncEnv[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const env of envs.splice(0)) await env.close()
})

async function makeEnv(
  opts?: Parameters<typeof createSyncEnv>[0],
): Promise<SyncEnv> {
  const env = await createSyncEnv(opts)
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

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function inv(
  env: SyncEnv,
  peers: readonly SyncPeer[],
  opts: Omit<InvariantOptions, 'instances' | 'server'> = {},
): Promise<void> {
  await assertAllInvariants({ instances: peers, server: env.server, ...opts })
}

async function setupBase(base: Vault): Promise<{ env: SyncEnv; a: SyncPeer; b: SyncPeer }> {
  const env = await makeEnv()
  const a = env.addPeer('a')
  await a.writeVault(base)
  await sync(a)
  const b = env.addPeer('b')
  await sync(b)
  return { env, a, b }
}

function assertNoRefToMissing(env: SyncEnv): void {
  const refPrefix = `${env.root}/refs/`
  for (const key of env.server.listKeys(refPrefix, { includeHidden: true })) {
    if (!key.endsWith('.json')) continue
    const bytes = env.server.readObject(key)
    if (bytes === null) continue
    const ref = parseRef(bytes)
    if (ref === null) continue
    expect(env.server.readObject(`${env.root}/revisions/${ref.head}.rev`), `${key} -> ${ref.head}`).not.toBeNull()
  }
}

function revisionContentKey(doc: RevisionDoc): string {
  return `${canonicalJson(stripVaultRev(doc.vault))}\u0000${canonicalMeta(docMeta(doc))}`
}

/**
 * J-04/J-05 恢复后共用的收口断言：
 * - localHead 与已应用 vault、已发布本端 ref 一致（稳定态无 pending）；
 * - 从当前 ref 头可达的修订内容唯一（无重复内容分支增长；崩溃遗留孤儿修订允许存在）；
 * - 全量全局不变量 + 稳态再同步零写、零修订数增长（允许孤儿，不再造重复分支）。
 */
async function assertRecoveredStable(
  env: SyncEnv,
  peers: readonly SyncPeer[],
): Promise<void> {
  for (const peer of peers) {
    const state = await peer.readState()
    expect(state.localHead, `${peer.name} 恢复后 localHead 应非空`).not.toBeNull()
    expect(state.headDoc, `${peer.name} 恢复后 headDoc 应非空`).not.toBeNull()
    expect(state.headDoc!.id, `${peer.name} localHead 与 headDoc 不一致`).toBe(state.localHead)
    expect(state.pendingPublish, `${peer.name} 稳定态不应残留 pendingPublish`).toBe(false)
    expect(
      canonicalJson(stripVaultRev(await peer.readVault())),
      `${peer.name} 已应用 vault 与 localHead 快照不一致`,
    ).toBe(canonicalJson(stripVaultRev(state.headDoc!.vault)))
    const refBytes = env.server.readObject(`${env.root}/refs/${peer.deviceId}.json`)
    expect(refBytes, `${peer.name} 本端 ref 缺失`).not.toBeNull()
    expect(parseRef(refBytes!)?.head, `${peer.name} 本端 ref 头未对齐 localHead`).toBe(state.localHead)
  }
  const graphBefore = await env.loadGraph()
  const byContent = new Map<string, string[]>()
  for (const id of graphBefore.reachableFromRefs()) {
    const key = revisionContentKey(graphBefore.nodes.get(id)!)
    const ids = byContent.get(key) ?? []
    ids.push(id)
    byContent.set(key, ids)
  }
  for (const ids of byContent.values()) {
    expect(ids, `可达修订出现重复内容分支：${ids.join(', ')}`).toHaveLength(1)
  }
  const nodeCountBefore = graphBefore.nodes.size
  await inv(env, peers, { verifyZeroWrite: true })
  const graphAfter = await env.loadGraph()
  expect(graphAfter.nodes.size, '稳态再同步出现重复内容分支/修订增长').toBe(nodeCountBefore)
}

describe('F-01..F-05 发布阶段失败与重试', () => {
  it('F-01 修订 PUT 500（未提交）：无 ref 写入、localHead 不前移、本地改动保留，重试收敛', { timeout: 30_000 }, async () => {
    const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
    const headBefore = (await a.readState()).localHead
    await edit(a, (v) => { findEntry(v, 'x1').note = 'local-edit'; v.updatedAt = 2001 })
    const rule = env.server.control.inject({
      match: { method: 'PUT', path: /\/revisions\// },
      action: { type: 'status', status: 500, body: 'boom' },
    })
    const mark = env.server.mark()
    await expect(sync(a)).rejects.toThrow()
    rule.dispose()
    expect(putCounts(env.server.since(mark), new RegExp(`/refs/${a.deviceId}\\.json`))).toEqual({})
    expect((await a.readState()).headDoc!.id).toBe(headBefore)
    expect(findEntry(await a.readVault(), 'x1').note).toBe('local-edit')
    assertNoRefToMissing(env)
    const retry = notBusy(await sync(a))
    expect(retry.action).toBe('uploaded')
    await sync(b)
    expect(await converged([a, b])).toBe(true)
    await inv(env, [a, b])
    expect(findEntry(await b.readVault(), 'x1').note).toBe('local-edit')
    expectNoViolations(env.server)
    expectRevisionImmutable(env.server.log)
  })

  it('F-02 修订 PUT 提交后返回 500（响应丢失）：重试收敛、不覆盖同键字节、无 ref→missing', { timeout: 30_000 }, async () => {
    const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
    await edit(a, (v) => { findEntry(v, 'x1').note = 'after-commit'; v.updatedAt = 2001 })
    const rule = env.server.control.inject({
      match: { method: 'PUT', path: /\/revisions\// },
      action: { type: 'status', status: 500, afterCommit: true },
    })
    // 第一次 PUT 提交后报错；客户端失败
    await expect(sync(a)).rejects.toThrow()
    rule.dispose()
    assertNoRefToMissing(env)
    expect((await a.readVault()).entries[0]!.note).toBe('after-commit')
    const retry = notBusy(await sync(a))
    expect(retry.action).toBe('uploaded')
    await sync(b)
    expect(await converged([a, b])).toBe(true)
    await inv(env, [a, b])
    expect(findEntry(await b.readVault(), 'x1').note).toBe('after-commit')
    expectRevisionImmutable(env.server.log)
    expectNoViolations(env.server)
  })

  it('F-03 修订 PUT 成功后、ref PUT 前崩溃并重启：未发布改动仍在，重试收敛', { timeout: 30_000 }, async () => {
    const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
    const headBefore = (await a.readState()).localHead
    await edit(a, (v) => { findEntry(v, 'x1').note = 'crash-edit'; v.updatedAt = 2001 })
    const crashing: SyncStore = {
      list: (p) => a.store.list(p),
      get: (k) => a.store.get(k),
      put: async (k, d) => {
        if (k.startsWith('refs/')) throw new Error('crash before ref')
        await a.store.put(k, d)
      },
      delete: (k) => a.store.delete(k),
    }
    const mark = env.server.mark()
    await expect(a.sync({ store: crashing })).rejects.toThrow('crash before ref')
    expect(putCounts(env.server.since(mark), new RegExp(`/refs/${a.deviceId}\\.json`))).toEqual({})
    expect((await a.readState()).headDoc!.id).toBe(headBefore)
    expect(findEntry(await a.readVault(), 'x1').note).toBe('crash-edit')
    await a.restart()
    const retry = notBusy(await sync(a))
    expect(retry.action).toBe('uploaded')
    assertNoRefToMissing(env)
    await sync(b)
    expect(await converged([a, b])).toBe(true)
    await inv(env, [a, b])
    expect(findEntry(await b.readVault(), 'x1').note).toBe('crash-edit')
    expectNoViolations(env.server)
  })

  it('F-04 ref PUT 500（未提交）：修订已在上传但 localHead 不前进，重试收敛', { timeout: 30_000 }, async () => {
    const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
    const headBefore = (await a.readState()).localHead
    await edit(a, (v) => { findEntry(v, 'x1').note = 'ref-fail'; v.updatedAt = 2001 })
    const rule = env.server.control.inject({
      match: { method: 'PUT', path: new RegExp(`${escapeRegExp(env.root)}/refs/${escapeRegExp(a.deviceId)}\\.json$`) },
      action: { type: 'status', status: 500 },
    })
    await expect(sync(a)).rejects.toThrow()
    rule.dispose()
    expect((await a.readState()).headDoc!.id).toBe(headBefore)
    expect(parseRef(env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)!)!.head).toBe(headBefore)
    expect(findEntry(await a.readVault(), 'x1').note).toBe('ref-fail')
    assertNoRefToMissing(env)
    const retry = notBusy(await sync(a))
    expect(retry.action).toBe('uploaded')
    await sync(b)
    expect(await converged([a, b])).toBe(true)
    await inv(env, [a, b])
    expectRevisionImmutable(env.server.log)
  })

  it('F-05 ref PUT 提交后响应丢失：重试修复 own ref，不覆盖他人 ref，最终收敛', { timeout: 30_000 }, async () => {
    const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
    await edit(a, (v) => { findEntry(v, 'x1').note = 'a-edit'; v.updatedAt = 2001 })
    await edit(b, (v) => { v.entries.push(mkEntry('y1', { order: 1 })); v.updatedAt = 2002 })
    const rule = env.server.control.inject({
      match: { method: 'PUT', path: new RegExp(`${escapeRegExp(env.root)}/refs/${escapeRegExp(a.deviceId)}\\.json$`) },
      action: { type: 'status', status: 500, afterCommit: true },
    })
    await expect(sync(a)).rejects.toThrow()
    rule.dispose()
    const rb = notBusy(await sync(b))
    expect(['uploaded', 'merged']).toContain(rb.action)
    const headB = (await b.readState()).localHead!
    assertNoRefToMissing(env)
    const retry = notBusy(await sync(a))
    expect(['uploaded', 'merged']).toContain(retry.action)
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    await inv(env, [a, b])
    const graph = await env.loadGraph()
    expect(graph.refs.get(a.deviceId)!.head).toBe((await a.readState()).localHead)
    expect(graph.refs.get(b.deviceId)!.head).toBe(headB)
    expect(findEntry(await a.readVault(), 'x1').note).toBe('a-edit')
    expect((await a.readVault()).entries.some((e) => e.uuid === 'y1')).toBe(true)
    expectRevisionImmutable(env.server.log)
    expectNoViolations(env.server)
  })
})

describe('F-06..F-09 读取/损坏/口令失败零写', () => {
  it('F-06 list refs 500：脏 A 与干净 C 均停止本端，零云写、不改本地；解除后收敛', { timeout: 30_000 }, async () => {
    const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
    await edit(a, (v) => { findEntry(v, 'x1').note = 'dirty-a'; v.updatedAt = 2001 })
    await edit(b, (v) => { v.entries.push(mkEntry('y1', { order: 1 })); v.updatedAt = 2002 })
    await sync(b)
    const c = env.addPeer('c')
    const aState = await a.readState()
    const aVault = await a.readVaultJson()
    const rule = env.server.control.inject({
      match: { method: 'PROPFIND', path: /\/refs$/, occurrence: 'every' },
      action: { type: 'status', status: 500 },
    })
    let mark = env.server.mark()
    await expect(sync(a)).rejects.toThrow()
    expectZeroWrite(env.server, mark)
    expect(await a.readState()).toEqual(aState)
    expect(await a.readVaultJson()).toBe(aVault)
    // 干净实例 C 同样零写
    mark = env.server.mark()
    await expect(sync(c)).rejects.toThrow()
    expectZeroWrite(env.server, mark)
    expect((await c.readState()).localHead).toBeNull()
    rule.dispose()
    const ra = notBusy(await sync(a))
    expect(ra.action).toBe('merged')
    await sync(b)
    expect(notBusy(await sync(c)).action).toBe('downloaded')
    expect(await converged([a, b, c])).toBe(true)
    await inv(env, [a, b, c])
  })

  it('F-07 GET 远端修订 500 / 断连：不改 vault/state、零云写，恢复后收敛', async () => {
    for (const mode of ['status', 'drop'] as const) {
      const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
      await edit(b, (v) => { v.entries.push(mkEntry('y1', { order: 1 })); v.updatedAt = 2001 })
      const rb = notBusy(await sync(b))
      const headB = rb.newRevisionId!
      const stateBefore = await a.readState()
      const vaultBefore = await a.readVaultJson()
      const rule = env.server.control.inject({
        match: { method: 'GET', path: `${env.root}/revisions/${headB}.rev` },
        action: mode === 'status' ? { type: 'status', status: 500 } : { type: 'dropConnection' },
      })
      const mark = env.server.mark()
      await expect(sync(a)).rejects.toThrow()
      rule.dispose()
      expectZeroWrite(env.server, mark)
      expect(await a.readState()).toEqual(stateBefore)
      expect(await a.readVaultJson()).toBe(vaultBefore)
      const retry = notBusy(await sync(a))
      expect(retry.action).toBe('downloaded')
      expect(await converged([a, b])).toBe(true)
    }
  })

  it('F-08 损坏修订（截断/翻转/非 JSON/坏 base64/缺字段/id 不符/未知 format）：零写且不删除坏对象，修复后恢复', { timeout: 30_000 }, async () => {
    const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
    await edit(b, (v) => { v.entries.push(mkEntry('y1', { order: 1 })); v.updatedAt = 2001 })
    const rb = notBusy(await sync(b))
    const headB = rb.newRevisionId!
    const revPath = `${env.root}/revisions/${headB}.rev`
    const original = env.server.readObject(revPath)!
    const docB = (await env.loadGraph()).nodes.get(headB)!
    const utf8 = new TextEncoder()
    const envelope = JSON.parse(new TextDecoder().decode(original)) as Record<string, unknown>
    const badIdDoc = { ...docB, id: 'other-id' }
    const badBytes = await encodeRevisionDoc(badIdDoc, env.password, env.profile)
    const badFormat = utf8.encode(
      JSON.stringify(await createBackupEnvelope(JSON.stringify({ ...docB, format: 2 }), env.password, env.profile)),
    )
    const badBase64 = utf8.encode(
      JSON.stringify({ ...envelope, ciphertext: '@@@not-base64@@@' }),
    )
    const missingField = { ...envelope }
    delete missingField['ciphertext']
    const variants: Array<[string, Uint8Array]> = [
      ['truncate', original.slice(0, 12)],
      ['flip', (() => { const c = original.slice(); c[0] = c[0]! ^ 0xff; return c })()],
      ['invalid-json', utf8.encode('{broken')],
      ['bad-base64', badBase64],
      ['missing-field', utf8.encode(JSON.stringify(missingField))],
      ['id-mismatch', badBytes],
      ['unknown-format', badFormat],
    ]
    const stateBefore = await a.readState()
    const vaultBefore = await a.readVaultJson()
    for (const [name, bytes] of variants) {
      env.server.seedObject(revPath, original)
      env.server.corruptObject(revPath, () => bytes)
      const mark = env.server.mark()
      await expect(sync(a), name).rejects.toThrow()
      expectZeroWrite(env.server, mark)
      expect(await a.readState(), name).toEqual(stateBefore)
      expect(await a.readVaultJson(), name).toBe(vaultBefore)
      expect(env.server.readObject(revPath), name).not.toBeNull()
    }
    env.server.seedObject(revPath, original)
    const ok = notBusy(await sync(a))
    expect(ok.action).toBe('downloaded')
    expect(await converged([a, b])).toBe(true)
    await inv(env, [a, b])
  })

  it('F-09 错误口令（本地干净/脏）：零 PUT/DELETE，本地不变，坏对象不删；正确口令恢复', async () => {
    for (const dirtyLocal of [false, true]) {
      const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
      await edit(b, (v) => { v.entries.push(mkEntry('y1', { order: 1 })); v.updatedAt = 2001 })
      await sync(b)
      if (dirtyLocal) {
        await edit(a, (v) => { findEntry(v, 'x1').note = 'local-dirty'; v.updatedAt = 2002 })
      }
      const stateBefore = await a.readState()
      const vaultBefore = await a.readVaultJson()
      const mark = env.server.mark()
      await expect(a.sync({ password: '错误口令' })).rejects.toThrow()
      expectZeroWrite(env.server, mark)
      expect(await a.readState()).toEqual(stateBefore)
      expect(await a.readVaultJson()).toBe(vaultBefore)
      expect(env.server.readObject(`${env.root}/revisions/${stateBefore.localHead}.rev`)).not.toBeNull()
      const retry = notBusy(await sync(a))
      expect(['downloaded', 'merged']).toContain(retry.action)
      await sync(b)
      expect(await converged([a, b])).toBe(true)
      if (dirtyLocal) expect(findEntry(await a.readVault(), 'x1').note).toBe('local-dirty')
    }
  })
})

describe('F-11..F-13 网络错误、无效 ref 与坏 ref', () => {
  it('F-11 各阶段断连/网络失败：不丢改动、无 ref→missing，错误为中文且不含凭据，重试收敛', async () => {
    const scenarios: Array<{
      name: string
      inject: (env: SyncEnv) => ReturnType<SyncEnv['server']['control']['inject']>
      setupDirty: 'a' | 'b' | 'both'
      target: 'a' | 'b'
    }> = [
      { name: 'list-refs', setupDirty: 'both', target: 'a', inject: (env) => env.server.control.inject({ match: { method: 'PROPFIND', path: /\/refs$/ }, action: { type: 'dropConnection' } }) },
      { name: 'get-ref', setupDirty: 'both', target: 'a', inject: (env) => env.server.control.inject({ match: { method: 'GET', path: new RegExp(`${escapeRegExp(env.root)}/refs/dev-b\\.json$`) }, action: { type: 'dropConnection' } }) },
      { name: 'get-revision', setupDirty: 'b', target: 'a', inject: (env) => env.server.control.inject({ match: { method: 'GET', path: /\/revisions\/.+\.rev$/ }, action: { type: 'dropConnection' } }) },
      { name: 'put-revision', setupDirty: 'a', target: 'a', inject: (env) => env.server.control.inject({ match: { method: 'PUT', path: /\/revisions\// }, action: { type: 'dropConnection' } }) },
      { name: 'put-ref', setupDirty: 'a', target: 'a', inject: (env) => env.server.control.inject({ match: { method: 'PUT', path: /\/refs\// }, action: { type: 'dropConnection' } }) },
    ]
    for (const sc of scenarios) {
      const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
      if (sc.setupDirty === 'b' || sc.setupDirty === 'both') {
        await edit(b, (v) => { v.entries.push(mkEntry('y1', { order: 1 })); v.updatedAt = 2001 })
        await sync(b)
      }
      if (sc.setupDirty === 'a' || sc.setupDirty === 'both') {
        await edit(a, (v) => { findEntry(v, 'x1').note = `dirty-${sc.name}`; v.updatedAt = 2002 })
      }
      const target = sc.target === 'a' ? a : b
      const stateBefore = await target.readState()
      const rule = sc.inject(env)
      let caught: unknown
      try {
        await sync(target)
      } catch (err) {
        caught = err
      }
      rule.dispose()
      expect(caught, sc.name).toBeInstanceOf(Error)
      const msg = (caught as Error).message
      expect(msg, sc.name).toMatch(/[\u4e00-\u9fff]/)
      expect(msg, sc.name).not.toContain('webdav-pass')
      expect(msg, sc.name).not.toContain('同步口令')
      expect(msg, sc.name).not.toContain(a.cred.password)
      if (sc.name === 'list-refs' || sc.name === 'get-ref' || sc.name === 'get-revision') {
        expect(await target.readState(), sc.name).toEqual(stateBefore)
      }
      assertNoRefToMissing(env)
      await drain([a, b])
      expect(await converged([a, b]), sc.name).toBe(true)
      if (sc.setupDirty === 'a' || sc.setupDirty === 'both') {
        expect(findEntry(await a.readVault(), 'x1').note, sc.name).toContain('dirty')
      }
      if (sc.setupDirty === 'b' || sc.setupDirty === 'both') {
        expect((await a.readVault()).entries.some((e) => e.uuid === 'y1'), sc.name).toBe(true)
      }
    }
  })

  it('F-12 ref 指向缺失修订：忽略并告警、不删除；对端补写目标后可纳入合并', async () => {
    const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ghost = JSON.stringify({ format: 1, head: 'missing-rev', updatedAt: 1 })
    env.server.seedObject(`${env.root}/refs/ghost.json`, ghost)
    await edit(b, (v) => { v.entries.push(mkEntry('y1', { order: 1 })); v.updatedAt = 2001 })
    await sync(b)
    const mark = env.server.mark()
    const ra = notBusy(await sync(a))
    expect(['downloaded', 'merged']).toContain(ra.action)
    expect(warn).toHaveBeenCalled()
    expect(env.server.readObject(`${env.root}/refs/ghost.json`)).not.toBeNull()
    expect(env.server.since(mark).some((e) => e.method === 'DELETE')).toBe(false)
    expect(findEntry(await a.readVault(), 'y1').order).toBe(1)
    // 对端补写目标修订后，ghost ref 生效并被纳入
    const snap = snapshotFromVault(mkVault([mkEntry('x1', { note: 'base' }), mkEntry('y1', { order: 1 }), mkEntry('z1', { order: 2 })], []), { logicalTime: 1, deviceId: 'ghost-dev' })
    const ghostDoc = {
      format: 1 as const,
      id: 'missing-rev',
      parents: [],
      deviceId: 'ghost-dev',
      generation: 1,
      logicalTime: 1,
      createdAt: 1,
      ...snap,
    }
    env.server.seedObject(`${env.root}/revisions/missing-rev.rev`, await encodeRevisionDoc(ghostDoc, env.password, env.profile))
    const rb = notBusy(await sync(a))
    expect(['downloaded', 'merged']).toContain(rb.action)
    expect((await a.readVault()).entries.some((e) => e.uuid === 'z1')).toBe(true)
    expect(env.server.readObject(`${env.root}/refs/ghost.json`)).not.toBeNull()
  })

  it('F-13 坏 ref（非 JSON/未知 format/空或非字符串 head/超大文件）忽略并告警、零写不删除；额外字段按 JSON 宽容忽略', async () => {
    const { env, a, b } = await setupBase(mkVault([mkEntry('x1')]))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const badRefs: Array<[string, string]> = [
      ['nonjson.json', '{bad'],
      ['format2.json', JSON.stringify({ format: 2, head: 'x', updatedAt: 1 })],
      ['emptyhead.json', JSON.stringify({ format: 1, head: '', updatedAt: 1 })],
      ['numhead.json', JSON.stringify({ format: 1, head: 5, updatedAt: 1 })],
      ['huge.json', JSON.stringify({ format: 1, head: 'x', updatedAt: 1, pad: 'x'.repeat(5000) })],
    ]
    for (const [name, content] of badRefs) env.server.seedObject(`${env.root}/refs/${name}`, content)
    env.server.seedObject(`${env.root}/refs/extra.json`, JSON.stringify({ format: 1, head: (await a.readState()).localHead, updatedAt: 1, extra: true }))
    await edit(b, (v) => { v.entries.push(mkEntry('y1', { order: 1 })) })
    await sync(b)
    const mark = env.server.mark()
    const r = notBusy(await sync(a))
    expect(['downloaded', 'merged']).toContain(r.action)
    expect(warn).toHaveBeenCalled()
    expect(env.server.since(mark).some((e) => e.method === 'DELETE')).toBe(false)
    expect(env.server.since(mark).some((e) => e.method === 'PUT' && (e.path.includes('/revisions/') || badRefs.some(([n]) => e.path.endsWith(`/refs/${n}`))))).toBe(false)
    for (const [name] of badRefs) expect(env.server.readObject(`${env.root}/refs/${name}`)).not.toBeNull()
    expect(env.server.readObject(`${env.root}/refs/extra.json`)).not.toBeNull()
    expect(await converged([a, b])).toBe(true)
    expect((await a.readVault()).entries.some((e) => e.uuid === 'y1')).toBe(true)
  })
})

describe('F-14..F-16 应用/状态落盘失败与重复请求幂等', () => {
  it('F-14 本地 vault 应用失败（apply 合并 / pull 合并）：状态与本地写入不前移、重试成功', async () => {
    // apply 合并：合并修订已发布但 applyVaultJson 失败 → 状态停在本地提交头，不写 vault；重试收敛
    {
      const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
      await edit(b, (v) => { v.entries.push(mkEntry('y1', { order: 1 })); v.updatedAt = 2001 })
      await sync(b)
      await edit(a, (v) => { findEntry(v, 'x1').note = 'local-edit'; v.updatedAt = 2002 })
      const stateBefore = await a.readState()
      const vaultBefore = await a.readVaultJson()
      const mark = env.server.mark()
      await expect(
        a.sync({ applyVaultJson: async () => { throw new Error('apply merge boom') } }),
      ).rejects.toThrow('apply merge boom')
      const afterFail = await a.readState()
      // 本地提交已保存（新本地头），但未前移到合并结果；vault 未被半应用
      expect(afterFail.localHead).not.toBe(stateBefore.localHead)
      expect(afterFail.headDoc!.parents).toEqual([stateBefore.localHead])
      expect(await a.readVaultJson()).toBe(vaultBefore)
      // 合并修订与 own ref 已发布（仅本地状态停在本地提交头）；任何 ref 不得指向缺失修订
      assertNoRefToMissing(env)
      expect(env.server.since(mark).some((e) => e.method === 'DELETE')).toBe(false)
      const retry = notBusy(await sync(a))
      expect(['downloaded', 'merged']).toContain(retry.action)
      await sync(b)
      expect(await converged([a, b])).toBe(true)
      expect(findEntry(await a.readVault(), 'x1').note).toBe('local-edit')
      expect(findEntry(await a.readVault(), 'y1').order).toBe(1)
    }
    // pull 合并：零云写；两步持久化先保存原 head + pendingApplyDoc，apply 失败保留待应用文档，重试恢复并收敛
    {
      const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
      await edit(b, (v) => { v.entries.push(mkEntry('y1', { order: 1 })); v.updatedAt = 2001 })
      await sync(b)
      await edit(a, (v) => { findEntry(v, 'x1').note = 'local-edit'; v.updatedAt = 2002 })
      const headBefore = (await a.readState()).localHead
      const vaultBefore = await a.readVaultJson()
      const mark = env.server.mark()
      await expect(
        a.sync({ mode: 'pull', applyVaultJson: async () => { throw new Error('apply boom') } }),
      ).rejects.toThrow('apply boom')
      expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
      const afterFail = await a.readState()
      expect(afterFail.pendingPublish).toBe(false)
      expect(afterFail.localHead).toBe(headBefore)
      expect(afterFail.headDoc!.id).toBe(headBefore)
      expect(afterFail.pendingApplyDoc).not.toBeNull()
      expect(afterFail.pendingApplyBaseHash).not.toBeNull()
      expect(findEntry(afterFail.pendingApplyDoc!.vault, 'y1').order).toBe(1)
      expect(findEntry(afterFail.pendingApplyDoc!.vault, 'x1').note).toBe('local-edit')
      expect(await a.readVaultJson()).toBe(vaultBefore)
      // 重试 pull：入口按基线 hash 重放应用并晋升 pending（startupApplied=true），本轮无新远端变化 → in-sync
      const pulled = notBusy(await a.sync({ mode: 'pull' }))
      expect(pulled.action).toBe('in-sync')
      expect(pulled.applied).toBe(true)
      expect(pulled.state.pendingPublish).toBe(true)
      expect(pulled.state.pendingApplyDoc).toBeNull()
      expect(pulled.state.headDoc!.id).toBe(pulled.state.localHead)
      expect(findEntry(await a.readVault(), 'x1').note).toBe('local-edit')
      expect(findEntry(await a.readVault(), 'y1').order).toBe(1)
      const applied = notBusy(await sync(a))
      expect(applied.action).toBe('uploaded')
      expect(applied.state.pendingPublish).toBe(false)
      await sync(b)
      expect(await converged([a, b])).toBe(true)
      expect(findEntry(await b.readVault(), 'x1').note).toBe('local-edit')
    }
  })

  it('pull 两步持久化：首次状态保存失败 → 零 vault 应用、状态不变；apply 失败（锁定）保留 pendingApplyDoc，重放收敛', async () => {
    // (a) 首保存失败：零 apply、状态/vault 不变
    {
      const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
      await edit(b, (v) => { v.entries.push(mkEntry('y1', { order: 1 })); v.updatedAt = 2001 })
      await sync(b)
      await edit(a, (v) => { findEntry(v, 'x1').note = 'save-fail-local'; v.updatedAt = 2002 })
      const stateBefore = await a.readState()
      const vaultBefore = await a.readVaultJson()
      let applyCalls = 0
      await expect(
        a.sync({
          mode: 'pull',
          saveState: async () => { throw new Error('first save fail') },
          applyVaultJson: async (json) => {
            applyCalls++
            await a.storage.set(VAULT_KEY, json)
          },
        }),
      ).rejects.toThrow('first save fail')
      expect(applyCalls).toBe(0)
      expect(await a.readState()).toEqual(stateBefore)
      expect(await a.readVaultJson()).toBe(vaultBefore)
    }
    // (b) 首保存成功、apply 抛锁定错误：保留原 head + pendingApplyDoc；解锁重试重放并收敛
    {
      const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
      await edit(b, (v) => { v.entries.push(mkEntry('y1', { order: 1 })); v.updatedAt = 2001 })
      await sync(b)
      await edit(a, (v) => { findEntry(v, 'x1').note = 'locked-local'; v.updatedAt = 2002 })
      const headBefore = (await a.readState()).localHead
      const vaultBefore = await a.readVaultJson()
      await expect(
        a.sync({ mode: 'pull', applyVaultJson: async () => { throw new Error('vault locked') } }),
      ).rejects.toThrow('vault locked')
      const locked = await a.readState()
      expect(locked.pendingPublish).toBe(false)
      expect(locked.localHead).toBe(headBefore)
      expect(locked.pendingApplyDoc).not.toBeNull()
      expect(locked.pendingApplyDoc!.vault.entries.map((e) => e.uuid).sort()).toEqual(['x1', 'y1'])
      expect(await a.readVaultJson()).toBe(vaultBefore)
      let replayCalls = 0
      const res = notBusy(await a.sync({
        mode: 'pull',
        applyVaultJson: async (json) => {
          replayCalls++
          await a.storage.set(VAULT_KEY, json)
        },
      }))
      expect(replayCalls).toBe(1)
      expect(res.action).toBe('in-sync')
      expect(res.applied).toBe(true)
      expect(res.state.pendingApplyDoc).toBeNull()
      expect(res.state.pendingPublish).toBe(true)
      expect(findEntry(await a.readVault(), 'x1').note).toBe('locked-local')
      expect(findEntry(await a.readVault(), 'y1').order).toBe(1)
      const applied = notBusy(await sync(a))
      expect(applied.state.pendingPublish).toBe(false)
      await sync(b)
      expect(await converged([a, b])).toBe(true)
    }
  })

  it('pull 两步持久化：apply 后最终晋升保存前崩溃 → 重启按 vault 内容直接晋升（不重放），待发布冲突记录与双方值不丢', async () => {
    const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
    await edit(a, (v) => { findEntry(v, 'x1').note = 'A-local'; v.updatedAt = 2001 })
    await edit(b, (v) => { findEntry(v, 'x1').note = 'B-remote'; v.updatedAt = 2002 })
    expect(notBusy(await sync(b)).action).toBe('uploaded')
    const headBefore = (await a.readState()).localHead
    let saveCalls = 0
    let firstApplyJson: string | null = null
    await expect(
      a.sync({
        mode: 'pull',
        saveState: async (s) => {
          saveCalls++
          if (saveCalls === 2) throw new Error('crash after apply')
          await saveVersionedSyncState(a.storage, a.sourceId, s)
        },
        applyVaultJson: async (json) => {
          firstApplyJson = json
          await a.storage.set(VAULT_KEY, json)
        },
      }),
    ).rejects.toThrow('crash after apply')
    expect(firstApplyJson).not.toBeNull()
    const persisted = await a.readState()
    expect(persisted.pendingPublish).toBe(false)
    expect(persisted.localHead).toBe(headBefore)
    expect(persisted.headDoc!.id).toBe(headBefore)
    expect(persisted.pendingApplyDoc).not.toBeNull()
    expect(persisted.pendingApplyDoc!.conflicts).toHaveLength(1)
    const sides = persisted.pendingApplyDoc!.conflicts[0]!.sides.map((s) => s.value).sort()
    expect(sides).toEqual(['A-local', 'B-remote'])
    // 崩溃前 vault 已应用：与待应用文档快照一致
    expect(canonicalJson(stripVaultRev(await a.readVault()))).toBe(
      canonicalJson(stripVaultRev(persisted.pendingApplyDoc!.vault)),
    )
    await a.restart()
    const replayed: string[] = []
    const res = notBusy(await a.sync({
      applyVaultJson: async (json) => {
        replayed.push(json)
        await a.storage.set(VAULT_KEY, json)
      },
    }))
    // vault 已等于 pendingApplyDoc 内容：直接晋升不重放 apply
    expect(replayed).toHaveLength(0)
    expect(res.action).toBe('uploaded')
    expect(res.state.pendingPublish).toBe(false)
    expect(res.state.pendingApplyDoc).toBeNull()
    const finalConflict = res.state.workingMeta.conflicts.find((c) => c.kind === 'entry' && c.targetId === 'x1')!
    expect(finalConflict.sides.map((s) => s.value).sort()).toEqual(['A-local', 'B-remote'])
    expect(findEntry(await a.readVault(), 'x1').note).toBe(finalConflict.sides[finalConflict.winner]!.value)
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    expectNoViolations(env.server)
  })

  it('pull 两步持久化：应用到一半抛出（vault 已写成）→ 重启按内容直接晋升；不覆盖后到的用户编辑', async () => {
    // (a) 应用到一半：applyVaultJson 已写入 pending 内容后抛错 → 重启见 vault==pendingApplyDoc 直接晋升
    {
      const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
      await edit(b, (v) => { v.entries.push(mkEntry('y1', { order: 1 })); v.updatedAt = 2001 })
      await sync(b)
      await edit(a, (v) => { findEntry(v, 'x1').note = 'half-local'; v.updatedAt = 2002 })
      await expect(
        a.sync({
          mode: 'pull',
          applyVaultJson: async (json) => {
            await a.storage.set(VAULT_KEY, json)
            throw new Error('half applied')
          },
        }),
      ).rejects.toThrow('half applied')
      const afterHalf = await a.readState()
      expect(afterHalf.pendingApplyDoc).not.toBeNull()
      expect(canonicalJson(stripVaultRev(await a.readVault()))).toBe(
        canonicalJson(stripVaultRev(afterHalf.pendingApplyDoc!.vault)),
      )
      let replayCalls = 0
      const res = notBusy(await a.sync({
        mode: 'pull',
        applyVaultJson: async (json) => {
          replayCalls++
          await a.storage.set(VAULT_KEY, json)
        },
      }))
      expect(replayCalls).toBe(0)
      expect(res.action).toBe('in-sync')
      expect(res.state.pendingPublish).toBe(true)
      expect(res.state.pendingApplyDoc).toBeNull()
      expect(findEntry(await a.readVault(), 'x1').note).toBe('half-local')
      expect(findEntry(await a.readVault(), 'y1').order).toBe(1)
      expect(notBusy(await sync(a)).state.pendingPublish).toBe(false)
      await sync(b)
      expect(await converged([a, b])).toBe(true)
    }
  })

  it('pull 两步持久化：崩溃期间用户编辑与冲突裁决保留（丢弃 pendingApplyDoc 按最新本地重算，绝不覆盖本地）', { timeout: 60_000 }, async () => {
    // (a) 本地在待应用期间被用户编辑：丢弃 pendingApplyDoc 重算合并，编辑与远端变更都保留
    {
      const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
      await edit(b, (v) => { v.entries.push(mkEntry('y1', { order: 1 })); v.updatedAt = 2001 })
      await sync(b)
      await edit(a, (v) => { findEntry(v, 'x1').note = 'before-crash'; v.updatedAt = 2002 })
      await expect(
        a.sync({ mode: 'pull', applyVaultJson: async () => { throw new Error('locked') } }),
      ).rejects.toThrow('locked')
      expect((await a.readState()).pendingApplyDoc).not.toBeNull()
      // 崩溃期间用户编辑本地 vault
      await edit(a, (v) => { findEntry(v, 'x1').note = 'user-after-crash'; v.updatedAt = 2003 })
      const res = notBusy(await a.sync({ mode: 'pull' }))
      expect(res.action).toBe('merged')
      expect(res.state.pendingApplyDoc).toBeNull()
      expect(res.state.pendingPublish).toBe(true)
      expect(findEntry(await a.readVault(), 'x1').note).toBe('user-after-crash')
      expect(findEntry(await a.readVault(), 'y1').order).toBe(1)
      const applied = notBusy(await sync(a))
      expect(applied.state.pendingPublish).toBe(false)
      await sync(b)
      expect(await converged([a, b])).toBe(true)
      expect(findEntry(await b.readVault(), 'x1').note).toBe('user-after-crash')
    }
    // (b) 崩溃期间用户裁决既有冲突：裁决结果保留，不被待应用文档覆盖
    {
      const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' }), mkEntry('x2', { order: 1 })]))
      await edit(a, (v) => { findEntry(v, 'x1').note = 'A-local'; v.updatedAt = 2001 })
      await edit(b, (v) => { findEntry(v, 'x1').note = 'B-remote'; v.updatedAt = 2002 })
      expect(notBusy(await sync(b)).action).toBe('uploaded')
      await sync(a)
      const conflictState = await a.readState()
      const openConflict = conflictState.workingMeta.conflicts.find((c) => !c.resolved)
      expect(openConflict).toBeDefined()
      const conflictId = openConflict!.id
      // 对端继续推进，本地继续编辑，触发下一次 pull 待应用文档
      await edit(b, (v) => { v.entries.push(mkEntry('y1', { order: 2 })); v.updatedAt = 3001 })
      await sync(b)
      await edit(a, (v) => { findEntry(v, 'x2').note = 'x2-local'; v.updatedAt = 3002 })
      await expect(
        a.sync({ mode: 'pull', applyVaultJson: async () => { throw new Error('locked') } }),
      ).rejects.toThrow('locked')
      const pendingState = await a.readState()
      expect(pendingState.pendingApplyDoc).not.toBeNull()
      // 用户裁决既有冲突（模拟 host 解决器：写 vault + workingMeta，保留 pendingApplyDoc 字段）
      const c = pendingState.workingMeta.conflicts.find((x) => x.id === conflictId)!
      const pick: 0 | 1 = c.winner === 0 ? 1 : 0
      const chosen = c.sides[pick]!.value
      const stamp = { logicalTime: pendingState.headDoc!.logicalTime + 1, deviceId: a.deviceId }
      const resolved = resolveConflict(await a.readVault(), pendingState.workingMeta, conflictId, pick, stamp, 5000)
      await a.writeVault(resolved.vault)
      await a.writeState({ ...pendingState, workingMeta: resolved.meta })
      // 重启同步：vault 偏离 pendingApplyDoc 与基线 hash → 丢弃待应用文档，按最新本地+裁决重算合并
      const res = notBusy(await sync(a))
      expect(['uploaded', 'merged']).toContain(res.action)
      expect(res.state.pendingApplyDoc).toBeNull()
      const resolvedRecord = res.state.workingMeta.conflicts.find((x) => x.id === conflictId)!
      expect(resolvedRecord.resolved).toBe(true)
      expect(resolvedRecord.resolvedStamp).toEqual(stamp)
      const vaultAfter = await a.readVault()
      expect(findEntry(vaultAfter, 'x1').note).toBe(chosen)
      expect(findEntry(vaultAfter, 'x2').note).toBe('x2-local')
      expect(findEntry(vaultAfter, 'y1').order).toBe(2)
      await sync(b)
      await drain([a, b])
      expect(await converged([a, b])).toBe(true)
      expect(findEntry(await b.readVault(), 'x1').note).toBe(chosen)
    }
  })

  it('F-15 本地状态保存失败：vault/云端结果不丢，重启重试收敛且不产生分支爆炸/重复 RC', { timeout: 30_000 }, async () => {
    // (a) 本地提交状态保存失败
    {
      const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
      await edit(a, (v) => { findEntry(v, 'x1').note = 'local-saved-fail'; v.updatedAt = 2001 })
      let failed = false
      const failingSave = async (s: VersionedSyncState): Promise<void> => {
        if (!failed) {
          failed = true
          throw new Error('save boom')
        }
        await saveVersionedSyncState(a.storage, a.sourceId, s)
      }
      await expect(a.sync({ saveState: failingSave })).rejects.toThrow('save boom')
      expect(findEntry(await a.readVault(), 'x1').note).toBe('local-saved-fail')
      expect((await a.readState()).headDoc!.vault.entries[0]!.note).toBe('base')
      await a.restart()
      const retry = notBusy(await sync(a))
      expect(['uploaded', 'merged']).toContain(retry.action)
      await sync(b)
      expect(await converged([a, b])).toBe(true)
      await inv(env, [a, b])
      expect(findEntry(await b.readVault(), 'x1').note).toBe('local-saved-fail')
      const sizeBefore = (await env.loadGraph()).nodes.size
      const mark = env.server.mark()
      expect(notBusy(await sync(a)).action).toBe('in-sync')
      expectZeroWrite(env.server, mark)
      expect((await env.loadGraph()).nodes.size).toBe(sizeBefore)
    }
    // (b) 快进应用后状态保存失败
    {
      const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
      await edit(b, (v) => { findEntry(v, 'x1').note = 'remote-change'; v.updatedAt = 2001 })
      await sync(b)
      let failed = false
      const failingSave = async (s: VersionedSyncState): Promise<void> => {
        if (!failed) {
          failed = true
          throw new Error('save boom')
        }
        await saveVersionedSyncState(a.storage, a.sourceId, s)
      }
      await expect(a.sync({ saveState: failingSave })).rejects.toThrow('save boom')
      expect(findEntry(await a.readVault(), 'x1').note).toBe('remote-change')
      expect((await a.readState()).headDoc!.vault.entries[0]!.note).toBe('base')
      await a.restart()
      const retry = notBusy(await sync(a))
      expect(['merged', 'downloaded']).toContain(retry.action)
      expect(await converged([a, b])).toBe(true)
      expect(findEntry(await a.readVault(), 'x1').note).toBe('remote-change')
      await sync(b)
      const sizeBefore = (await env.loadGraph()).nodes.size
      const mark = env.server.mark()
      expect(notBusy(await sync(a)).action).toBe('in-sync')
      expectZeroWrite(env.server, mark)
      expect((await env.loadGraph()).nodes.size).toBe(sizeBefore)
    }
  })

  it('F-16 成功响应幂等重发（GET/PUT/DELETE 同键同字节重复一次、list 乱序）：无违例、最终一致', async () => {
    const duplicate = (base: SyncStore): SyncStore => ({
      list: async (p) => (await base.list(p)).slice().reverse(),
      get: async (k) => {
        const first = await base.get(k)
        await base.get(k)
        return first
      },
      put: async (k, d) => {
        await base.put(k, d)
        await base.put(k, d)
      },
      delete: async (k) => {
        await base.delete(k)
        await base.delete(k)
      },
    })
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(mkVault([mkEntry('x1', { label: 'base' })]))
    const storeA = duplicate(a.store)
    const syncA = (overrides?: Parameters<SyncPeer['sync']>[0]) => a.sync({ store: storeA, ...overrides })
    expect(notBusy(await syncA()).action).toBe('uploaded')
    const b = env.addPeer('b')
    const storeB = duplicate(b.store)
    const syncB = (overrides?: Parameters<SyncPeer['sync']>[0]) => b.sync({ store: storeB, ...overrides })
    expect(notBusy(await syncB()).action).toBe('downloaded')
    await edit(a, (v) => { findEntry(v, 'x1').label = 'from-a'; v.updatedAt = 2001 })
    await edit(b, (v) => { findEntry(v, 'x1').label = 'from-b'; v.updatedAt = 2002 })
    const ra = notBusy(await syncA())
    expect(ra.action).toBe('uploaded')
    const rb = notBusy(await syncB())
    expect(rb.action).toBe('merged')
    expect(rb.conflicts).toHaveLength(1)
    await syncA({ historyWindow: 0 })
    await syncB({ historyWindow: 0 })
    expect(await converged([a, b])).toBe(true)
    expectNoViolations(env.server)
    expectRevisionImmutable(env.server.log, { allowIdenticalRetry: true })
    // 排空后稳态：无不同字节重复 PUT；再次同步不产生新修订
    const before = (await env.loadGraph()).nodes.size
    expect(['in-sync', 'uploaded']).toContain(notBusy(await syncA({ historyWindow: 0 })).action)
    expect(['in-sync', 'uploaded']).toContain(notBusy(await syncB({ historyWindow: 0 })).action)
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    expect((await env.loadGraph()).nodes.size).toBeLessThanOrEqual(before + 1)
    expectNoViolations(env.server)
  })
})

describe("mode:'pull' 模式与 pending 发布", () => {
  it('pull 干净快进：零 put/delete、不写本端 ref，应用远端 vault；再 pull in-sync 零写', async () => {
    const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
    await edit(b, (v) => { findEntry(v, 'x1').note = 'remote-pull'; v.updatedAt = 2001 })
    await sync(b)
    const ownRefBefore = env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)!
    const mark = env.server.mark()
    const res = notBusy(await a.sync({ mode: 'pull' }))
    expect(res.action).toBe('downloaded')
    expect(res.applied).toBe(true)
    expect(res.state.pendingPublish).toBe(false)
    expect(findEntry(await a.readVault(), 'x1').note).toBe('remote-pull')
    expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
    expect(env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)).toEqual(ownRefBefore)
    const mark2 = env.server.mark()
    const again = notBusy(await a.sync({ mode: 'pull' }))
    expect(again.action).toBe('in-sync')
    expect(env.server.since(mark2).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
    expect(await converged([a, b])).toBe(true)
  })

  it('pull 脏本地无远端变化：生成 pending 本地修订、应用 vault、零云写；再 pull 保留 pending；apply 补发布', async () => {
    const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
    await edit(a, (v) => { findEntry(v, 'x1').note = 'pull-local'; v.updatedAt = 2001 })
    const oldHead = (await a.readState()).localHead
    const mark = env.server.mark()
    const res = notBusy(await a.sync({ mode: 'pull' }))
    expect(res.action).toBe('pending')
    expect(res.state.pendingPublish).toBe(true)
    expect(res.state.localHead).toBe(res.newRevisionId)
    expect(res.state.localHead).not.toBe(oldHead)
    expect(res.state.headDoc!.parents).toEqual([oldHead])
    expect(res.applied).toBe(false)
    expect(findEntry(await a.readVault(), 'x1').note).toBe('pull-local')
    expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
    // 再 pull：无远端变化，pending 保留、零写
    const mark2 = env.server.mark()
    const again = notBusy(await a.sync({ mode: 'pull' }))
    expect(again.action).toBe('in-sync')
    expect(again.state.pendingPublish).toBe(true)
    expect(env.server.since(mark2).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
    // 状态在云端尚不存在 pending 修订
    expect(env.server.readObject(`${env.root}/revisions/${res.state.localHead}.rev`)).toBeNull()
    // apply 补发布 pending 修订与 ref，清 pendingPublish
    const applied = notBusy(await sync(a))
    expect(applied.action).toBe('uploaded')
    expect(applied.state.pendingPublish).toBe(false)
    expect(applied.newRevisionId).toBe(res.state.localHead)
    expect(env.server.readObject(`${env.root}/revisions/${res.state.localHead}.rev`)).not.toBeNull()
    expect(parseRef(env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)!)!.head).toBe(res.state.localHead)
    await sync(b)
    expect(await converged([a, b])).toBe(true)
    expect(findEntry(await b.readVault(), 'x1').note).toBe('pull-local')
    expectNoViolations(env.server)
    expectRevisionImmutable(env.server.log)
  })

  it('pull 脏本地 + 远端新头：本地生成合并 pending 修订、应用 vault、零云写；apply 后收敛', async () => {
    const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
    await edit(a, (v) => { findEntry(v, 'x1').note = 'a-local'; v.updatedAt = 2001 })
    await edit(b, (v) => { v.entries.push(mkEntry('y1', { order: 1 })); v.updatedAt = 2002 })
    const rb = notBusy(await sync(b))
    const headA0 = (await a.readState()).localHead
    const mark = env.server.mark()
    const pulled = notBusy(await a.sync({ mode: 'pull' }))
    expect(pulled.action).toBe('merged')
    expect(pulled.applied).toBe(true)
    expect(pulled.state.pendingPublish).toBe(true)
    const pendingDoc = pulled.state.headDoc!
    expect(pendingDoc.parents).not.toContain(headA0)
    expect(pendingDoc.parents).toContain(rb.newRevisionId!)
    expect(pendingDoc.generation).toBeGreaterThan(Math.max(1, 2))
    expect(pendingDoc.logicalTime).toBeGreaterThan(Math.max(1, 2))
    expect(findEntry(await a.readVault(), 'x1').note).toBe('a-local')
    expect(findEntry(await a.readVault(), 'y1').order).toBe(1)
    expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
    expect(env.server.readObject(`${env.root}/revisions/${pendingDoc.id}.rev`)).toBeNull()
    const applied = notBusy(await sync(a))
    expect(['uploaded', 'merged']).toContain(applied.action)
    expect(applied.state.pendingPublish).toBe(false)
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    expect(findEntry(await b.readVault(), 'x1').note).toBe('a-local')
    expectNoViolations(env.server)
    expectRevisionImmutable(env.server.log)
  })

  it('pull pending 待发布期间远端再推进：下一轮 pull 合并更新 pending、零写；apply 一次发布', async () => {
    const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
    await edit(a, (v) => { findEntry(v, 'x1').note = 'a-local'; v.updatedAt = 2001 })
    const p1 = notBusy(await a.sync({ mode: 'pull' }))
    expect(p1.action).toBe('pending')
    expect(p1.state.pendingPublish).toBe(true)
    await edit(b, (v) => { v.entries.push(mkEntry('y2', { order: 2 })); v.updatedAt = 2002 })
    await sync(b)
    const mark = env.server.mark()
    const p2 = notBusy(await a.sync({ mode: 'pull' }))
    expect(p2.action).toBe('merged')
    expect(p2.state.pendingPublish).toBe(true)
    expect(p2.applied).toBe(true)
    expect(findEntry(await a.readVault(), 'y2').order).toBe(2)
    expect(findEntry(await a.readVault(), 'x1').note).toBe('a-local')
    expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
    const applied = notBusy(await sync(a))
    expect(['uploaded', 'merged']).toContain(applied.action)
    expect(applied.state.pendingPublish).toBe(false)
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    expect(findEntry(await b.readVault(), 'x1').note).toBe('a-local')
    expect(findEntry(await b.readVault(), 'y2').order).toBe(2)
  })

  it('pull 预检错误（损坏修订/错口令）：零云写、本地不变；pull lease 被占返回 busy 零请求', async () => {
    const { env, a, b } = await setupBase(mkVault([mkEntry('x1')]))
    await edit(b, (v) => { v.entries.push(mkEntry('y1', { order: 1 })) })
    const bHead = notBusy(await sync(b)).newRevisionId!
    const stateBefore = await a.readState()
    const vaultBefore = await a.readVaultJson()
    // 损坏远端修订：预检解码失败，零写、本地不变
    const revPath = `${env.root}/revisions/${bHead}.rev`
    const original = env.server.readObject(revPath)!
    env.server.corruptObject(revPath, (d) => {
      d[0] = d[0]! ^ 0xff
      return d
    })
    let mark = env.server.mark()
    await expect(a.sync({ mode: 'pull' })).rejects.toThrow()
    expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
    expect(await a.readState()).toEqual(stateBefore)
    expect(await a.readVaultJson()).toBe(vaultBefore)
    env.server.seedObject(revPath, original)
    // 错口令
    mark = env.server.mark()
    await expect(a.sync({ mode: 'pull', password: '错误口令' })).rejects.toThrow()
    expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
    expect(await a.readState()).toEqual(stateBefore)
    expect(await a.readVaultJson()).toBe(vaultBefore)
    const held = await a.lease.acquire(a.sourceId)
    expect(held).not.toBeNull()
    const markBusy = env.server.mark()
    expect(await a.sync({ mode: 'pull' })).toEqual({ action: 'busy' })
    expect(env.server.since(markBusy)).toEqual([])
    await held!.release()
  })

  it('pull 本地空库首次脏改动：pending 根修订 + apply 补发布（本端 ref 缺失时创建）', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(mkVault([mkEntry('x1', { note: 'fresh-pull' })]))
    const mark = env.server.mark()
    const pulled = notBusy(await a.sync({ mode: 'pull' }))
    expect(pulled.action).toBe('pending')
    expect(pulled.state.pendingPublish).toBe(true)
    expect(pulled.state.headDoc!.parents).toEqual([])
    expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
    expect(env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)).toBeNull()
    const applied = notBusy(await sync(a))
    expect(applied.action).toBe('uploaded')
    expect(applied.state.pendingPublish).toBe(false)
    expect(applied.newRevisionId).toBe(pulled.state.localHead)
    expect(parseRef(env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)!)!.head).toBe(pulled.state.localHead)
    expect(env.server.readObject(`${env.root}/revisions/${pulled.state.localHead}.rev`)).not.toBeNull()
  })

  it('apply 补发布时本端 ref 已指向 pending 头：不再重复 PUT ref，仅上传修订并清 pending', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(mkVault([mkEntry('x1', { note: 'base' })]))
    await sync(a)
    await edit(a, (v) => { findEntry(v, 'x1').note = 'ref-already'; v.updatedAt = 2001 })
    const pulled = notBusy(await a.sync({ mode: 'pull' }))
    const pendingId = pulled.state.localHead!
    // 模拟上次 apply 在写出 own ref 后、清 pending 状态前崩溃
    env.server.seedObject(`${env.root}/refs/${a.deviceId}.json`, serializeRef(pendingId, 1))
    const mark = env.server.mark()
    const applied = notBusy(await sync(a))
    expect(applied.action).toBe('uploaded')
    expect(applied.state.pendingPublish).toBe(false)
    expect(putCounts(env.server.since(mark), new RegExp(`/refs/${a.deviceId}\\.json`))).toEqual({})
    expect(putCounts(env.server.since(mark), /\/revisions\//)[`${env.root}/revisions/${pendingId}.rev`]).toBe(1)
    expect(parseRef(env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)!)!.head).toBe(pendingId)
  })

  it('apply 补发布本端 pending 修订遇同键损坏或内容不一致残留：删除后重写修复，保留 pending 状态收敛', async () => {
    // 损坏已存在修订（模拟半上传/0 字节残留）：仅本端未发布 pending 头允许删除重写
    {
      const env = await makeEnv()
      const a = env.addPeer('a')
      await a.writeVault(mkVault([mkEntry('x1', { note: 'base' })]))
      await sync(a)
      await edit(a, (v) => { findEntry(v, 'x1').note = 'corrupt-pending'; v.updatedAt = 2001 })
      const pulled = notBusy(await a.sync({ mode: 'pull' }))
      const pendingDoc = pulled.state.headDoc!
      const revPath = `${env.root}/revisions/${pendingDoc.id}.rev`
      env.server.seedObject(revPath, new Uint8Array([9, 8, 7, 6]))
      const mark = env.server.mark()
      const ok = notBusy(await sync(a))
      expect(ok.state.pendingPublish).toBe(false)
      expect(putCounts(env.server.since(mark), new RegExp(`/revisions/${pendingDoc.id}\\.rev$`))).toEqual({
        [`${env.root}/revisions/${pendingDoc.id}.rev`]: 1,
      })
      expect(env.server.since(mark).some((e) => e.method === 'DELETE' && e.path.endsWith(`${pendingDoc.id}.rev`))).toBe(true)
      const stored = env.server.readObject(revPath)!
      const decoded = await decodeRevisionDoc(stored, a.password, pendingDoc.id)
      expect(decoded.vault.entries[0]!.note).toBe('corrupt-pending')
      expect(parseRef(env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)!)!.head).toBe(pendingDoc.id)
      const b = env.addPeer('b')
      await sync(b)
      expect(findEntry(await b.readVault(), 'x1').note).toBe('corrupt-pending')
    }
    // 同键已存在但明文内容不同（残留错配对象）：同样删除后重写为 pending 文档
    {
      const env = await makeEnv()
      const a = env.addPeer('a')
      await a.writeVault(mkVault([mkEntry('x1', { note: 'base' })]))
      await sync(a)
      await edit(a, (v) => { findEntry(v, 'x1').note = 'mismatch-pending'; v.updatedAt = 2001 })
      const pulled = notBusy(await a.sync({ mode: 'pull' }))
      const pendingDoc = pulled.state.headDoc!
      const otherDoc = {
        ...pendingDoc,
        vault: { ...pendingDoc.vault, entries: [{ ...pendingDoc.vault.entries[0]!, note: 'different-content' }] },
      }
      env.server.seedObject(
        `${env.root}/revisions/${pendingDoc.id}.rev`,
        await encodeRevisionDoc(otherDoc, a.password, a.profile),
      )
      const mark = env.server.mark()
      const ok = notBusy(await sync(a))
      expect(ok.state.pendingPublish).toBe(false)
      expect(env.server.since(mark).some((e) => e.method === 'DELETE' && e.path.endsWith(`${pendingDoc.id}.rev`))).toBe(true)
      expect(putCounts(env.server.since(mark), new RegExp(`/revisions/${pendingDoc.id}\\.rev$`))).toEqual({
        [`${env.root}/revisions/${pendingDoc.id}.rev`]: 1,
      })
      const decoded = await decodeRevisionDoc(
        env.server.readObject(`${env.root}/revisions/${pendingDoc.id}.rev`)!,
        a.password,
        pendingDoc.id,
      )
      expect(decoded.vault.entries[0]!.note).toBe('mismatch-pending')
      expect(parseRef(env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)!)!.head).toBe(pendingDoc.id)
    }
  })

  it('非 pending 修订 id 已存在损坏/错配对象：仍拒绝覆盖、对象与状态不变、无 DELETE', async () => {
    const { env, a } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
    await edit(a, (v) => { findEntry(v, 'x1').note = 'local-commit'; v.updatedAt = 2001 })
    const revPath = `${env.root}/revisions/fixed-local-rev.rev`
    const corruptBytes = new Uint8Array([1, 2, 3, 4])
    env.server.seedObject(revPath, corruptBytes)
    const stateBefore = await a.readState()
    const ownRefBefore = env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)!
    const mark = env.server.mark()
    await expect(
      a.sync({ newId: () => 'fixed-local-rev' }),
    ).rejects.toThrow('已存在但无法解析，拒绝覆盖')
    expect(env.server.since(mark).some((e) => e.method === 'DELETE')).toBe(false)
    expect(putCounts(env.server.since(mark), new RegExp(`/revisions/fixed-local-rev\\.rev$`))).toEqual({})
    expect(env.server.readObject(revPath)).toEqual(corruptBytes)
    expect(await a.readState()).toEqual(stateBefore)
    expect(env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)).toEqual(ownRefBefore)
    expect(findEntry(await a.readVault(), 'x1').note).toBe('local-commit')
    // 非 pending 同键已存在但明文内容不同：同样拒绝覆盖（不删除/不改写，保留本地改动）
    const env2 = await makeEnv()
    const p = env2.addPeer('p')
    await p.writeVault(mkVault([mkEntry('x1', { note: 'base' })]))
    await sync(p)
    await edit(p, (v) => { findEntry(v, 'x1').note = 'local-commit-mismatch'; v.updatedAt = 2001 })
    const stateBefore2 = await p.readState()
    const head = stateBefore2.headDoc!
    const otherDoc = {
      ...head,
      id: 'fixed-local-rev',
      parents: [head.id],
      generation: head.generation + 1,
      logicalTime: head.logicalTime + 1,
      vault: { ...head.vault, entries: [{ ...head.vault.entries[0]!, note: 'different-content' }] },
    }
    const revPath2 = `${env2.root}/revisions/fixed-local-rev.rev`
    const otherBytes = await encodeRevisionDoc(otherDoc, p.password, p.profile)
    env2.server.seedObject(revPath2, otherBytes)
    const ownRefBefore2 = env2.server.readObject(`${env2.root}/refs/${p.deviceId}.json`)!
    const mark2 = env2.server.mark()
    await expect(
      p.sync({ newId: () => 'fixed-local-rev' }),
    ).rejects.toThrow('已存在且内容不一致，拒绝覆盖')
    expect(env2.server.since(mark2).some((e) => e.method === 'DELETE')).toBe(false)
    expect(env2.server.readObject(revPath2)).toEqual(otherBytes)
    expect(await p.readState()).toEqual(stateBefore2)
    expect(env2.server.readObject(`${env2.root}/refs/${p.deviceId}.json`)).toEqual(ownRefBefore2)
    expect(findEntry(await p.readVault(), 'x1').note).toBe('local-commit-mismatch')
  })

  it('pull pending 待发布期间本地再次修改：合并基准沿用 pending 头，父指针改指其已发布父链', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(mkVault([mkEntry('x1', { note: 'base' })]))
    const rootId = notBusy(await sync(a)).newRevisionId!
    await edit(a, (v) => { findEntry(v, 'x1').note = 'pending-1'; v.updatedAt = 2001 })
    const p1 = notBusy(await a.sync({ mode: 'pull' }))
    expect(p1.state.pendingPublish).toBe(true)
    const pending1 = p1.state.localHead!
    await edit(a, (v) => { findEntry(v, 'x1').note = 'pending-2'; v.updatedAt = 2002 })
    const mark = env.server.mark()
    const p2 = notBusy(await a.sync({ mode: 'pull' }))
    expect(p2.action).toBe('pending')
    expect(p2.state.pendingPublish).toBe(true)
    expect(p2.state.localHead).not.toBe(pending1)
    expect(p2.state.headDoc!.parents).toEqual([rootId])
    expect(findEntry(await a.readVault(), 'x1').note).toBe('pending-2')
    expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
    expect(notBusy(await sync(a)).state.pendingPublish).toBe(false)
    expect(parseRef(env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)!)!.head).toBe(p2.state.localHead)
  })

  it('pull 空本地遇到两个远端分叉头：本地生成合并 pending 根修订、零云写，apply 补发布后收敛', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(mkVault([mkEntry('o')]))
    const rootId = notBusy(await sync(a)).newRevisionId!
    const b = env.addPeer('b')
    const c = env.addPeer('c')
    notBusy(await sync(b))
    notBusy(await sync(c))
    await edit(b, (v) => { v.entries.push(mkEntry('b1', { order: 1 })); v.updatedAt = 2001 })
    const hb = notBusy(await sync(b)).newRevisionId!
    await edit(c, (v) => { v.entries.push(mkEntry('c1', { order: 2 })); v.updatedAt = 2002 })
    env.server.control.hideFromList(`${env.root}/refs/${b.deviceId}.json`, 1)
    const hc = notBusy(await sync(c)).newRevisionId!
    expect(hb).not.toBe(hc)
    expect(hb).not.toBe(rootId)
    const d = env.addPeer('d')
    const mark = env.server.mark()
    const pulled = notBusy(await d.sync({ mode: 'pull' }))
    expect(pulled.action).toBe('merged')
    expect(pulled.state.pendingPublish).toBe(true)
    expect(pulled.state.headDoc!.parents).toEqual([hb, hc].sort())
    const ids = (await d.readVault()).entries.map((e) => e.uuid).sort()
    expect(ids).toEqual(['b1', 'c1', 'o'])
    expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
    const applied = notBusy(await sync(d))
    expect(applied.state.pendingPublish).toBe(false)
    await drain([a, b, c, d])
    expect(await converged([a, b, c, d])).toBe(true)
  })

  it('pull 已有发布头遇到两个远端分叉头：本地合并为 pending 修订（含本地头父链）、零云写', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(mkVault([mkEntry('o')]))
    const rootId = notBusy(await sync(a)).newRevisionId!
    const b = env.addPeer('b')
    const c = env.addPeer('c')
    notBusy(await sync(b))
    notBusy(await sync(c))
    await edit(b, (v) => { v.entries.push(mkEntry('b1', { order: 1 })); v.updatedAt = 2001 })
    const hb = notBusy(await sync(b)).newRevisionId!
    await edit(c, (v) => { v.entries.push(mkEntry('c1', { order: 2 })); v.updatedAt = 2002 })
    env.server.control.hideFromList(`${env.root}/refs/${b.deviceId}.json`, 1)
    const hc = notBusy(await sync(c)).newRevisionId!
    const mark = env.server.mark()
    const pulled = notBusy(await a.sync({ mode: 'pull' }))
    expect(pulled.action).toBe('merged')
    expect(pulled.applied).toBe(true)
    expect(pulled.state.pendingPublish).toBe(true)
    expect(pulled.state.headDoc!.parents).toEqual([hb, hc].sort())
    expect(pulled.state.headDoc!.parents).not.toContain(rootId) // root 为两远端头共同祖先，最小父集去除冗余
    expect(findEntry(await a.readVault(), 'b1').order).toBe(1)
    expect(findEntry(await a.readVault(), 'c1').order).toBe(2)
    expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
    const applied = notBusy(await sync(a))
    expect(applied.state.pendingPublish).toBe(false)
    await drain([a, b, c])
    expect(await converged([a, b, c])).toBe(true)
  })

  it('pull 仅元数据变化合并：合并结果 vault 与本地一致时不重复应用 vault（applied=false），仍生成 pending', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(mkVault([mkEntry('x1', { note: 'base' })]))
    const rootId = notBusy(await sync(a)).newRevisionId!
    const b = env.addPeer('b')
    notBusy(await sync(b))
    await a.editState((st) => {
      st.workingMeta.tombstones.push({ kind: 'entry', id: 'ghost-a', stamp: { logicalTime: 50, deviceId: 'dev-ghost' } })
    })
    await b.editState((st) => {
      st.workingMeta.tombstones.push({ kind: 'entry', id: 'ghost-b', stamp: { logicalTime: 51, deviceId: 'dev-ghost' } })
    })
    const rb = notBusy(await sync(b))
    expect(rb.action).toBe('uploaded')
    const bHead = rb.newRevisionId!
    const mark = env.server.mark()
    const pulled = notBusy(await a.sync({ mode: 'pull' }))
    expect(pulled.action).toBe('merged')
    expect(pulled.applied).toBe(false)
    expect(pulled.state.pendingPublish).toBe(true)
    expect(pulled.state.headDoc!.parents).toEqual([bHead])
    expect(pulled.state.workingMeta.tombstones.map((t) => t.id).sort()).toEqual(['ghost-a', 'ghost-b'])
    expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
    expect(notBusy(await sync(a)).state.pendingPublish).toBe(false)
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    expect(rootId).toBeTruthy()
  })

  it('apply 补发布 pending 失败：修订/ref 失败时状态保持 pending，重试复用同键修订且仅一次 PUT', async () => {
    const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
    await edit(a, (v) => { findEntry(v, 'x1').note = 'pending-resend'; v.updatedAt = 2001 })
    const pulled = notBusy(await a.sync({ mode: 'pull' }))
    const pendingId = pulled.state.localHead!
    const rule = env.server.control.inject({
      match: { method: 'PUT', path: new RegExp(`${escapeRegExp(env.root)}/refs/${escapeRegExp(a.deviceId)}\\.json$`) },
      action: { type: 'status', status: 500 },
    })
    // 第一次 apply：修订已上传（+回读），ref 失败；状态仍 pending
    await expect(sync(a)).rejects.toThrow()
    rule.dispose()
    expect((await a.readState()).pendingPublish).toBe(true)
    expect((await a.readState()).localHead).toBe(pendingId)
    const revPath = `${env.root}/revisions/${pendingId}.rev`
    expect(env.server.readObject(revPath)).not.toBeNull()
    const putsAfterFail = putCounts(env.server.log, revPath)
    expect(putsAfterFail[revPath]).toBe(1)
    // 重试：检测同键已存在且内容一致 → 不再 PUT 修订，仅补 ref 并清 pending
    const retry = notBusy(await sync(a))
    expect(retry.action).toBe('uploaded')
    expect(retry.state.pendingPublish).toBe(false)
    expect(putCounts(env.server.log, revPath)[revPath]).toBe(1)
    expect(parseRef(env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)!)!.head).toBe(pendingId)
    await sync(b)
    expect(await converged([a, b])).toBe(true)
    expectNoViolations(env.server)
  })

  it('pull 脏本地且条目/标签数组乱序重排：首次应用规范化 vault（applied=true），二次 pull in-sync 零写', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(
      mkVault(
        [mkEntry('x2', { order: 2 }), mkEntry('x1', { order: 1 })],
        [mkTag('t2', 'Two'), mkTag('t1', 'One')],
      ),
    )
    expect(notBusy(await sync(a)).action).toBe('uploaded')
    // 仅乱序重排本地数组（内容不变），使本地 vault 与规范化 headDoc.vault 字节序不同
    await edit(a, (v) => {
      v.entries.reverse()
      v.tags.reverse()
    })
    const mark = env.server.mark()
    const first = notBusy(await a.sync({ mode: 'pull' }))
    expect(first.action).toBe('pending')
    expect(first.applied).toBe(true)
    expect(first.state.pendingPublish).toBe(true)
    const headId = first.state.localHead
    const vaultAfter = await a.readVault()
    expect(vaultAfter.entries.map((e) => e.uuid)).toEqual(['x1', 'x2'])
    expect(vaultAfter.tags.map((t) => t.id)).toEqual(['t1', 't2'])
    expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
    // 二次 pull：规范化 vault 已落地，不再重复生成 pending，零写 in-sync
    const mark2 = env.server.mark()
    const second = notBusy(await a.sync({ mode: 'pull' }))
    expect(second.action).toBe('in-sync')
    expect(second.applied).toBe(false)
    expect(second.state.localHead).toBe(headId)
    expect(second.state.pendingPublish).toBe(true)
    expect(env.server.since(mark2).filter((e) => e.method === 'PUT' || e.method === 'DELETE')).toEqual([])
  })

  it('pending 补发布前先做 refs/远端解码预检：错口令/损坏远端零 PUT/DELETE、状态仍 pending、pending 修订未上传', async () => {
    for (const fault of ['wrong-password', 'corrupt-remote'] as const) {
      const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
      await edit(a, (v) => { findEntry(v, 'x1').note = 'pending-local'; v.updatedAt = 2001 })
      const pulled = notBusy(await a.sync({ mode: 'pull' }))
      expect(pulled.state.pendingPublish).toBe(true)
      const pendingId = pulled.state.localHead!
      await edit(b, (v) => { v.entries.push(mkEntry('y1', { order: 1 })); v.updatedAt = 2002 })
      const bHead = notBusy(await sync(b)).newRevisionId!
      const stateBefore = await a.readState()
      const vaultBefore = await a.readVaultJson()
      const ownRefBefore = env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)!
      let restore: (() => void) | null = null
      if (fault === 'corrupt-remote') {
        const revPath = `${env.root}/revisions/${bHead}.rev`
        const original = env.server.readObject(revPath)!
        env.server.corruptObject(revPath, (d) => {
          d[0] = d[0]! ^ 0xff
          return d
        })
        restore = () => env.server.seedObject(revPath, original)
      }
      const mark = env.server.mark()
      await expect(
        a.sync(fault === 'wrong-password' ? { password: '错误口令' } : {}),
        fault,
      ).rejects.toThrow()
      expect(env.server.since(mark).filter((e) => e.method === 'PUT' || e.method === 'DELETE'), fault).toEqual([])
      expect(await a.readState(), fault).toEqual(stateBefore)
      expect((await a.readState()).pendingPublish, fault).toBe(true)
      expect(await a.readVaultJson(), fault).toBe(vaultBefore)
      expect(env.server.readObject(`${env.root}/revisions/${pendingId}.rev`), fault).toBeNull()
      expect(env.server.readObject(`${env.root}/refs/${a.deviceId}.json`), fault).toEqual(ownRefBefore)
      restore?.()
      const ok = notBusy(await sync(a))
      expect(ok.state.pendingPublish, fault).toBe(false)
      await sync(b)
      expect(await converged([a, b]), fault).toBe(true)
      expect(findEntry(await b.readVault(), 'x1').note, fault).toBe('pending-local')
      expect(findEntry(await b.readVault(), 'y1').order, fault).toBe(1)
    }
  })

  it('pull 快进后首次 apply 补写本端 ref（缺失或滞后）；list 滞后时读比对避免冗余 PUT', async () => {
    const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' })]))
    const rootHead = (await a.readState()).localHead!
    await edit(b, (v) => { findEntry(v, 'x1').note = 'remote-pull'; v.updatedAt = 2001 })
    const bHead = notBusy(await sync(b)).newRevisionId!
    const pulled = notBusy(await a.sync({ mode: 'pull' }))
    expect(pulled.action).toBe('downloaded')
    expect(parseRef(env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)!)!.head).toBe(rootHead)
    // 下一次 apply in-sync：补写本端 ref 到本地头，不产生修订写
    const mark = env.server.mark()
    const apply1 = notBusy(await sync(a))
    expect(apply1.action).toBe('in-sync')
    expect(parseRef(env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)!)!.head).toBe(bHead)
    expect(putCounts(env.server.since(mark), /\/revisions\//)).toEqual({})
    expect(putCounts(env.server.since(mark), new RegExp(`/refs/${a.deviceId}\\.json`))).toEqual({
      [`${env.root}/refs/${a.deviceId}.json`]: 1,
    })
    // 已对齐后再同步零写
    const markIdle = env.server.mark()
    expect(notBusy(await sync(a)).action).toBe('in-sync')
    expectZeroWrite(env.server, markIdle)
    // 本端 ref 缺失：apply 补建
    env.server.deleteObject(`${env.root}/refs/${a.deviceId}.json`)
    const markMissing = env.server.mark()
    expect(notBusy(await sync(a)).action).toBe('in-sync')
    expect(parseRef(env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)!)!.head).toBe(bHead)
    expect(putCounts(env.server.since(markMissing), new RegExp(`/refs/${a.deviceId}\\.json`))).toEqual({
      [`${env.root}/refs/${a.deviceId}.json`]: 1,
    })
    // list 滞后隐藏本端 ref：读取比对发现已同头，不冗余 PUT
    env.server.control.hideFromList(`${env.root}/refs/${a.deviceId}.json`, 1)
    const markLag = env.server.mark()
    expect(notBusy(await sync(a)).action).toBe('in-sync')
    expect(putCounts(env.server.since(markLag), /\/refs\//)).toEqual({})
    expectZeroWrite(env.server, markLag)
    expect(parseRef(env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)!)!.head).toBe(bHead)
  })
})

describe('J-04 本地同步状态损坏/换 DEK：保守恢复不丢本地改动、不误覆盖云端', () => {
  it('状态 JSON 损坏（明文）→ loadState 回落空状态；本轮不抛错、本地 vault 不丢，重同步收敛并保留双方内容', { timeout: 30_000 }, async () => {
    const { env, a, b } = await setupBase(mkVault([mkEntry('x1', { note: 'base' }), mkEntry('y1', { order: 1 })]))
    await edit(a, (v) => { findEntry(v, 'x1').note = 'A-local'; v.updatedAt = 2001 })
    await edit(b, (v) => { findEntry(v, 'y1').note = 'B-local'; v.updatedAt = 2002 })
    expect(notBusy(await sync(b)).action).toBe('uploaded')
    // 损坏 A 的版本化状态持久化键（非法 JSON → stateStore 回落空状态）
    await a.storage.set(VERSIONED_SYNC_STATE_KEY, '{bad-state-json')
    const res = await sync(a)
    expect(res.action).not.toBe('busy')
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    const va = await a.readVault()
    const metaJson = JSON.stringify((await a.readState()).workingMeta)
    // 本地改动不丢：在最终 vault 或冲突记录（ours/theirs/base）中可追溯；远端内容未被覆盖
    expect(findEntry(va, 'x1').note === 'A-local' || metaJson.includes('A-local'), 'A 本地改动丢失').toBe(true)
    expect(findEntry(va, 'y1').note).toBe('B-local')
    // 重新收敛后状态恢复有效且 ref 完整
    expect((await a.readState()).localHead).not.toBeNull()
    assertNoRefToMissing(env)
    await assertRecoveredStable(env, [a, b])
  })

  it('密封状态换 DEK/unseal 失败 → 回落空状态；本地 vault 不丢、不把本地误判干净覆盖云端，重同步收敛', { timeout: 30_000 }, async () => {
    const env = await makeEnv()
    let prefix = 'dek1:'
    const reverse = (text: string): string => [...text].reverse().join('')
    const seal = {
      async seal(plain: string): Promise<string> {
        return prefix + reverse(plain)
      },
      async unseal(sealed: string): Promise<string> {
        if (!sealed.startsWith(prefix)) throw new Error('wrong dek')
        return reverse(sealed.slice(prefix.length))
      },
    }
    const a = env.addPeer('a', { stateSeal: seal })
    await a.writeVault(mkVault([mkEntry('x1', { note: 'base' })]))
    expect(notBusy(await sync(a)).action).toBe('uploaded')
    await edit(a, (v) => { findEntry(v, 'x1').note = 'A-after-dek'; v.updatedAt = 2001 })
    // 模拟换 DEK：旧密文无法被新 seal 解开
    prefix = 'dek2:'
    const res = await sync(a)
    expect(res.action).not.toBe('busy')
    await drain([a])
    const va = await a.readVault()
    const metaJson = JSON.stringify((await a.readState()).workingMeta)
    // 换 DEK 导致状态不可读：本地 vault 改动不丢（最终 vault 或冲突记录可追溯），不静默丢失
    expect(findEntry(va, 'x1').note === 'A-after-dek' || metaJson.includes('A-after-dek')).toBe(true)
    expect(va.entries.some((e) => e.uuid === 'x1')).toBe(true)
    expect((await a.readState()).localHead).not.toBeNull()
    assertNoRefToMissing(env)
    await assertRecoveredStable(env, [a])
  })
})

describe('J-05 四个崩溃点冻结重启：本地改动不丢、无 ref→missing、最终收敛', () => {
  it('本地提交写前 / 修订PUT后refPUT前 / 合并结果应用前 / 应用后状态保存前 四点冻结 restart 后均收敛', { timeout: 60_000 }, async () => {
    const base = (): Vault => mkVault([mkEntry('x1', { note: 'base' }), mkEntry('y1', { note: 'y0', order: 1 })])

    // (1) 本地提交写入前崩溃（修订 PUT 500 未提交）
    {
      const env = await makeEnv()
      const a = env.addPeer('a')
      const b = env.addPeer('b')
      await a.writeVault(base()); await sync(a); await sync(b)
      await edit(a, (v) => { findEntry(v, 'x1').note = 'j5-p1'; v.updatedAt = 2001 })
      const rule = env.server.control.inject({ match: { method: 'PUT', path: /\/revisions\// }, action: { type: 'status', status: 500 } })
      await expect(sync(a)).rejects.toThrow()
      rule.dispose()
      await a.restart()
      expect((await sync(a)).action).not.toBe('busy')
      await drain([a, b])
      expect(await converged([a, b])).toBe(true)
      expect(findEntry(await a.readVault(), 'x1').note).toBe('j5-p1')
      assertNoRefToMissing(env)
      await assertRecoveredStable(env, [a, b])
    }

    // (2) 修订 PUT 成功后、ref PUT 前崩溃（ref PUT 500 未提交）+ restart
    {
      const env = await makeEnv()
      const a = env.addPeer('a')
      const b = env.addPeer('b')
      await a.writeVault(base()); await sync(a); await sync(b)
      await edit(a, (v) => { findEntry(v, 'x1').note = 'j5-p2'; v.updatedAt = 2002 })
      const rule = env.server.control.inject({
        match: { method: 'PUT', path: new RegExp(`/refs/${a.deviceId}\\.json$`) },
        action: { type: 'status', status: 500 },
      })
      await expect(sync(a)).rejects.toThrow()
      rule.dispose()
      await a.restart()
      expect((await sync(a)).action).not.toBe('busy')
      await drain([a, b])
      expect(await converged([a, b])).toBe(true)
      expect(findEntry(await a.readVault(), 'x1').note).toBe('j5-p2')
      assertNoRefToMissing(env)
      await assertRecoveredStable(env, [a, b])
    }

    // (3) 合并结果应用前崩溃（applyVaultJson 抛错）+ restart
    {
      const env = await makeEnv()
      const a = env.addPeer('a')
      const b = env.addPeer('b')
      await a.writeVault(base()); await sync(a); await sync(b)
      await edit(b, (v) => { findEntry(v, 'y1').note = 'j5-p3-remote'; v.updatedAt = 2003 })
      expect(notBusy(await sync(b)).action).toBe('uploaded')
      await edit(a, (v) => { findEntry(v, 'x1').note = 'j5-p3-local'; v.updatedAt = 2004 })
      let failApply = true
      await expect(
        sync(a, {
          applyVaultJson: async (json: string) => {
            if (failApply) {
              failApply = false
              throw new Error('crash before apply')
            }
            await a.storage.set(VAULT_KEY, json)
          },
        }),
      ).rejects.toThrow('crash before apply')
      await a.restart()
      expect((await sync(a)).action).not.toBe('busy')
      await drain([a, b])
      expect(await converged([a, b])).toBe(true)
      const va = await a.readVault()
      expect(findEntry(va, 'x1').note).toBe('j5-p3-local')
      expect(findEntry(va, 'y1').note).toBe('j5-p3-remote')
      assertNoRefToMissing(env)
      await assertRecoveredStable(env, [a, b])
    }

    // (4) 合并结果已应用、状态保存前崩溃（第二次 saveState 抛错）+ restart
    {
      const env = await makeEnv()
      const a = env.addPeer('a')
      const b = env.addPeer('b')
      await a.writeVault(base()); await sync(a); await sync(b)
      await edit(b, (v) => { findEntry(v, 'y1').note = 'j5-p4-remote'; v.updatedAt = 2005 })
      expect(notBusy(await sync(b)).action).toBe('uploaded')
      await edit(a, (v) => { findEntry(v, 'x1').note = 'j5-p4-local'; v.updatedAt = 2006 })
      let saveCalls = 0
      await expect(
        sync(a, {
          saveState: async (state) => {
            saveCalls += 1
            if (saveCalls === 2) throw new Error('crash before state save')
            await saveVersionedSyncState(a.storage, a.sourceId, state)
          },
        }),
      ).rejects.toThrow('crash before state save')
      expect(saveCalls).toBeGreaterThanOrEqual(2)
      await a.restart()
      expect((await sync(a)).action).not.toBe('busy')
      await drain([a, b])
      expect(await converged([a, b])).toBe(true)
      const va = await a.readVault()
      expect(findEntry(va, 'x1').note).toBe('j5-p4-local')
      expect(findEntry(va, 'y1').note).toBe('j5-p4-remote')
      assertNoRefToMissing(env)
      await assertRecoveredStable(env, [a, b])
    }
  })
})
