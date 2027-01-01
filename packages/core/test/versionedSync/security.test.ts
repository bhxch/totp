// packages/core/test/versionedSync/security.test.ts
// Task 8：安全与加密 N-01..N-07（引擎级：云端无明文、KDF 档位、篡改/错口令零写、恶意 key、修订不可变、密封状态）。
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OtpEntry, Tag, Vault } from '../../src/model'
import type { Seal } from '../../src/cloud/syncState'
import type { SyncStore, VersionedSyncState } from '../../src/sync/versioned/types'
import {
  VERSIONED_SYNC_STATE_KEY,
  loadVersionedSyncState,
  saveVersionedSyncState,
} from '../../src/sync/versioned/stateStore'
import { REF_PREFIX } from '../../src/sync/versioned/keys'
import { decodeRevisionDoc, encodeRevisionDoc } from '../../src/sync/versioned/revisionDoc'
import { createMemoryStorage } from '../../src/storage/memory'
import type { StorageAdapter } from '../../src/storage/adapter'
import { VAULT_KEY } from '../../src/storage/vaultStore'
import { createBackupEnvelope } from '../../src/backup/envelope'
import {
  createSyncEnv,
  edit,
  sync,
  converged,
  drain,
  type SyncEnv,
  type SyncPeer,
  type SyncCallOverrides,
} from './helpers/syncFixture'
import {
  expectNoViolations,
  expectRevisionImmutable,
  expectZeroWrite,
} from './helpers/webdavAssertions'
import { assertAllInvariants, type InvariantOptions } from './helpers/invariants'

const envs: SyncEnv[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const env of envs.splice(0)) await env.close()
})

async function makeEnv(opts?: Parameters<typeof createSyncEnv>[0]): Promise<SyncEnv> {
  const env = await createSyncEnv(opts)
  envs.push(env)
  return env
}

async function inv(
  env: SyncEnv,
  peers: readonly SyncPeer[],
  opts: Omit<InvariantOptions, 'instances' | 'server'> = {},
): Promise<void> {
  await assertAllInvariants({ instances: peers, server: env.server, ...opts })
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

/** 测试用流密钥异或 seal：落盘不含密钥/明文（真实宿主由安全库 DEK 密封）。 */
function makeSeal(key: string): Seal {
  const xor = (bytes: Uint8Array): Uint8Array => {
    const kb = new TextEncoder().encode(key)
    const out = new Uint8Array(bytes.length)
    for (let i = 0; i < bytes.length; i++) out[i] = bytes[i]! ^ kb[i % kb.length]!
    return out
  }
  return {
    seal: async (plain: string): Promise<string> => {
      const bytes = xor(new TextEncoder().encode(`OK:${plain}`))
      return `SEAL:${Buffer.from(bytes).toString('base64')}`
    },
    unseal: async (sealed: string): Promise<string> => {
      if (!sealed.startsWith('SEAL:')) throw new Error('bad seal key')
      const bytes = xor(new Uint8Array(Buffer.from(sealed.slice(5), 'base64')))
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      if (!text.startsWith('OK:')) throw new Error('bad seal key')
      return text.slice(3)
    },
  }
}

function sealedStateOverrides(peer: SyncPeer, seal: Seal): SyncCallOverrides {
  return {
    loadState: () => loadVersionedSyncState(peer.storage, peer.sourceId, seal),
    saveState: (s: VersionedSyncState) => saveVersionedSyncState(peer.storage, peer.sourceId, s, seal),
  }
}

describe('N-01 云端对象无哨兵明文及其 base64 形式；refs 仅随机 id；本地密封状态无明文', () => {
  it('多轮合并/冲突/墓碑后，syncRoot 下所有对象与 refs 无任何哨兵明文或 base64；修订可用口令解密', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const b = env.addPeer('b')
    const sealA = makeSeal('kA')
    const sealB = makeSeal('kB')
    const S = {
      issuer: 'SENTINEL-ISSUER',
      label: 'SENTINEL-LABEL',
      secret: 'SENTINEL-SECRET-NOTREAL',
      noteA: 'SENTINEL-NOTE-A',
      noteB: 'SENTINEL-NOTE-B',
      tag: 'SENTINEL-TAG-NAME',
      pattern: 'SENTINEL-PATTERN',
      deleted: 'SENTINEL-DELETED-UUID',
    }
    const sentinels = Object.values(S)
    await a.writeVault(
      mkVault(
        [
          mkEntry('x1', {
            issuer: S.issuer,
            label: S.label,
            secret: S.secret,
            note: 'base-note',
            matchRules: [{ strategy: 'regex', pattern: S.pattern }],
            tagIds: ['t1'],
          }),
          mkEntry(S.deleted, { order: 1 }),
        ],
        [mkTag('t1', S.tag)],
      ),
    )
    const pairs = [[a, sealA], [b, sealB]] as const
    const syncSealed = (p: SyncPeer, seal: Seal) => p.sync(sealedStateOverrides(p, seal))
    const drainSealed = async () => {
      for (let round = 0; round < 4; round++) {
        let allSync = true
        for (const [p, seal] of pairs) {
          const r = notBusy(await syncSealed(p, seal))
          if (r.action !== 'in-sync') allSync = false
        }
        if (allSync) return
      }
      throw new Error('sealed drain 未收敛')
    }
    notBusy(await syncSealed(a, sealA))
    notBusy(await syncSealed(b, sealB))
    // 两端同字段改成不同哨兵值 → 冲突记录双方值均含哨兵
    await edit(a, (v) => { findEntry(v, 'x1').note = S.noteA; v.updatedAt = 2001 })
    await edit(b, (v) => { findEntry(v, 'x1').note = S.noteB; v.updatedAt = 2002 })
    await drainSealed()
    // 删除条目产生含哨兵 id 的墓碑并传播
    await edit(a, (v) => { v.entries = v.entries.filter((e) => e.uuid !== S.deleted); v.updatedAt = 2003 })
    await drainSealed()
    const sa = await loadVersionedSyncState(a.storage, a.sourceId, sealA)
    const sb = await loadVersionedSyncState(b.storage, b.sourceId, sealB)
    expect(sa.localHead).toBe(sb.localHead)
    expect(sa.workingMeta.conflicts.length).toBeGreaterThan(0)
    expect(sa.workingMeta.tombstones.some((t) => t.id === S.deleted)).toBe(true)

    // 检查 syncRoot 下所有对象原始字节与文本
    const objects = env.server.snapshot().objects.filter(([key]) => key.startsWith(`${env.root}/`))
    expect(objects.length).toBeGreaterThan(0)
    for (const [key, bytes] of objects) {
      const text = new TextDecoder().decode(bytes)
      for (const s of sentinels) {
        expect(text, `${key} 泄漏明文 ${s}`).not.toContain(s)
        expect(text, `${key} 泄漏 base64 ${s}`).not.toContain(Buffer.from(s, 'utf8').toString('base64'))
      }
      if (key.startsWith(`${env.root}/refs/`)) {
        const parsed = JSON.parse(text) as Record<string, unknown>
        expect(Object.keys(parsed).sort()).toEqual(['format', 'head', 'updatedAt'])
        expect(parsed['format']).toBe(1)
        expect(parsed['head']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
        expect(typeof parsed['updatedAt']).toBe('number')
      }
      if (key.startsWith(`${env.root}/revisions/`)) {
        const id = key.slice(`${env.root}/revisions/`.length, -'.rev'.length)
        const doc = await decodeRevisionDoc(bytes, env.password, id)
        expect(findEntry(doc.vault, 'x1').issuer).toBe(S.issuer)
        expect(doc.vault.tags.map((t) => t.name)).toContain(S.tag)
        await expect(decodeRevisionDoc(bytes, '错误口令', id)).rejects.toThrow()
      }
    }
    // 本地状态密封落盘：raw 不含哨兵或 vault 明文
    for (const p of [a, b]) {
      const raw = await p.storage.get(VERSIONED_SYNC_STATE_KEY)
      expect(raw).not.toBeNull()
      for (const s of sentinels) expect(raw!).not.toContain(s)
      expect(raw!).not.toContain('JBSWY3DPEHPK3PXP')
      expect(raw!).toContain('SEAL:')
    }
    expectNoViolations(env.server)
  })
})

describe('N-02 KDF 档位与篡改参数钳制', () => {
  it('fast 与默认 balanced 修订均可正确解密；错误口令失败；超限/过小 KDF 声明在派生前拒绝', async () => {
    const fastEnv = await makeEnv({ profile: 'fast' })
    const fa = fastEnv.addPeer('a')
    await fa.writeVault(mkVault([mkEntry('x1')]))
    const fRes = notBusy(await sync(fa))
    const fastBytes = fastEnv.server.readObject(`${fastEnv.root}/revisions/${fRes.newRevisionId}.rev`)!
    const fastEnvJson = JSON.parse(new TextDecoder().decode(fastBytes)) as { kdf: { profile: string; m: number } }
    expect(fastEnvJson.kdf.profile).toBe('fast')
    const fastDoc = await decodeRevisionDoc(fastBytes, fastEnv.password, fRes.newRevisionId)
    expect(findEntry(fastDoc.vault, 'x1').uuid).toBe('x1')
    await expect(decodeRevisionDoc(fastBytes, '错误口令', fRes.newRevisionId)).rejects.toThrow()

    const balEnv = await makeEnv({ profile: 'balanced' })
    const ba = balEnv.addPeer('a')
    await ba.writeVault(mkVault([mkEntry('y1')]))
    const bRes = notBusy(await sync(ba))
    const balBytes = balEnv.server.readObject(`${balEnv.root}/revisions/${bRes.newRevisionId}.rev`)!
    const balEnvJson = JSON.parse(new TextDecoder().decode(balBytes)) as { kdf: { profile: string; m: number } }
    expect(balEnvJson.kdf.profile).toBe('balanced')
    const balDoc = await decodeRevisionDoc(balBytes, balEnv.password, bRes.newRevisionId)
    expect(findEntry(balDoc.vault, 'y1').uuid).toBe('y1')

    // 篡改 KDF 参数声明：超限/过小在密码验证前按结构非法拒绝
    const origin = JSON.parse(new TextDecoder().decode(fastBytes)) as { kdf: Record<string, unknown>; [k: string]: unknown }
    for (const [field, value] of [
      ['m', 1e9], ['t', 999], ['p', 999], ['m', 1], ['t', 0], ['p', 0],
    ] as const) {
      const bad = { ...origin, kdf: { ...origin.kdf, [field]: value } }
      const bytes = new TextEncoder().encode(JSON.stringify(bad))
      await expect(decodeRevisionDoc(bytes, fastEnv.password, fRes.newRevisionId), `${field}=${value}`).rejects.toThrow()
    }
  })
})

describe('N-03 云端修订篡改：零云端写、本地不变、坏对象不删', () => {
  it('bitflip/截断/替换信封字段/删字段/未知 format/文件内 id 不符：全部拒绝且零写', { timeout: 30_000 }, async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const b = env.addPeer('b')
    await a.writeVault(mkVault([mkEntry('x1')]))
    await sync(a)
    await sync(b)
    await edit(b, (v) => { v.entries.push(mkEntry('y1', { order: 1 })); v.updatedAt = 2001 })
    const headB = notBusy(await sync(b)).newRevisionId!
    const revPath = `${env.root}/revisions/${headB}.rev`
    const original = env.server.readObject(revPath)!
    const envelope = JSON.parse(new TextDecoder().decode(original)) as Record<string, unknown>
    const docB = (await env.loadGraph()).nodes.get(headB)!
    const missing = { ...envelope }
    delete missing['wrappedDek']
    const variants: Array<[string, Uint8Array]> = [
      ['bitflip', (() => { const c = original.slice(); c[c.length - 2] = c[c.length - 2]! ^ 0x01; return c })()],
      ['truncate', original.slice(0, Math.floor(original.length / 2))],
      ['replace-field', new TextEncoder().encode(JSON.stringify({ ...envelope, ciphertext: 'AAAA' }))],
      ['delete-field', new TextEncoder().encode(JSON.stringify(missing))],
      ['unknown-format', new TextEncoder().encode(JSON.stringify(await createBackupEnvelope(JSON.stringify({ ...docB, format: 2 }), env.password, env.profile)))],
      ['id-mismatch', await encodeRevisionDoc({ ...docB, id: 'different-id' }, env.password, env.profile)],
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
    expect(notBusy(await sync(a)).action).toBe('downloaded')
    expect(await converged([a, b])).toBe(true)
    await inv(env, [a, b])
  })
})

describe('N-04 错误口令：干净/脏本地均零云端写且状态不变，修正后无冲突副本', () => {
  it('错误口令零 PUT/DELETE、状态与 vault 不变、远端密文不删；正确口令同步恢复且无冲突', { timeout: 30_000 }, async () => {
    for (const dirty of [false, true]) {
      const env = await makeEnv()
      const a = env.addPeer('a')
      const b = env.addPeer('b')
      await a.writeVault(mkVault([mkEntry('x1', { note: 'base' })]))
      await sync(a)
      await sync(b)
      await edit(b, (v) => { v.entries.push(mkEntry('y1', { order: 1 })); v.updatedAt = 2001 })
      await sync(b)
      if (dirty) await edit(a, (v) => { findEntry(v, 'x1').note = 'local'; v.updatedAt = 2002 })
      const stateBefore = await a.readState()
      const vaultBefore = await a.readVaultJson()
      const mark = env.server.mark()
      await expect(a.sync({ password: '错误口令' })).rejects.toThrow()
      expectZeroWrite(env.server, mark)
      expect(await a.readState()).toEqual(stateBefore)
      expect(await a.readVaultJson()).toBe(vaultBefore)
      expect(env.server.since(mark).some((e) => e.method === 'DELETE')).toBe(false)
      const ok = notBusy(await sync(a))
      expect(['downloaded', 'merged']).toContain(ok.action)
      expect(ok.conflicts).toEqual([])
      await sync(b)
      expect(await converged([a, b])).toBe(true)
      await inv(env, [a, b])
      expect((await a.readVault()).entries.some((e) => e.uuid === 'y1')).toBe(true)
      if (dirty) expect(findEntry(await a.readVault(), 'x1').note).toBe('local')
    }
  })
})

describe('N-05 恶意 ref key / 头值：忽略且不发越界请求、不影响合法 ref', () => {
  it('注入穿越/百分号/控制字符/超长 ref key 与畸形 head：告警忽略、不 GET/DELETE 恶意路径，合法 ref 正常', async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const b = env.addPeer('b')
    await a.writeVault(mkVault([mkEntry('x1')]))
    await sync(a)
    await sync(b)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const badHeads: Array<[string, string]> = [
      ['badhead1.json', JSON.stringify({ format: 1, head: '../x', updatedAt: 1 })],
      ['badhead2.json', JSON.stringify({ format: 1, head: '%2e%2e', updatedAt: 1 })],
      ['badhead3.json', JSON.stringify({ format: 1, head: 'a\u0000b', updatedAt: 1 })],
      ['badhead4.json', JSON.stringify({ format: 1, head: 'a'.repeat(300), updatedAt: 1 })],
    ]
    for (const [name, content] of badHeads) env.server.seedObject(`${env.root}/refs/${name}`, content)
    const evilKeys = [
      'refs/../x.json',
      'refs/%2e%2e/x.json',
      'refs/a%2e%2e.json',
      'refs/with\u0000nul.json',
      `refs/${'a'.repeat(600)}.json`,
      'refs/sub/nested.json',
    ]
    const seenGets: string[] = []
    const wrapped: SyncStore = {
      list: async (prefix) => {
        const keys = await a.store.list(prefix)
        return prefix === REF_PREFIX ? [...keys, ...evilKeys] : keys
      },
      get: async (key) => {
        seenGets.push(key)
        return a.store.get(key)
      },
      put: (key, data) => a.store.put(key, data),
      delete: (key) => a.store.delete(key),
    }
    await edit(b, (v) => { v.entries.push(mkEntry('y1', { order: 1 })); v.updatedAt = 2001 })
    await sync(b)
    const mark = env.server.mark()
    const res = notBusy(await a.sync({ store: wrapped }))
    expect(['downloaded', 'merged']).toContain(res.action)
    expect(warn).toHaveBeenCalled()
    for (const key of seenGets) {
      expect(key, `不应请求恶意 key ${key}`).not.toMatch(/(\.\.|%|\\|\u0000)/)
      expect(key.length).toBeLessThan(300)
    }
    expect(env.server.since(mark).some((e) => e.method === 'DELETE')).toBe(false)
    for (const [name] of badHeads) expect(env.server.readObject(`${env.root}/refs/${name}`)).not.toBeNull()
    expect(findEntry(await a.readVault(), 'y1').order).toBe(1)
    expect(await converged([a, b])).toBe(true)
  })
})

describe('N-06 修订不可变：每修订 key 最多一次 PUT 且字节不变；pending 重试不重复 PUT', () => {
  it('多轮合并/冲突 + pull pending 发布失败重试：修订 PUT 均唯一且无 mock 违例', { timeout: 30_000 }, async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    const b = env.addPeer('b')
    await a.writeVault(mkVault([mkEntry('x1', { label: 'base' })]))
    await sync(a)
    await sync(b)
    await edit(a, (v) => { findEntry(v, 'x1').label = 'from-a'; v.updatedAt = 2001 })
    await edit(b, (v) => { findEntry(v, 'x1').label = 'from-b'; v.updatedAt = 2002 })
    await drain([a, b])
    // pull 产生 pending 修订；apply 首次发布时 ref PUT 失败，重试不得重复 PUT 修订
    await edit(a, (v) => { findEntry(v, 'x1').note = 'pending-note'; v.updatedAt = 2003 })
    const pulled = notBusy(await a.sync({ mode: 'pull' }))
    expect(pulled.state.pendingPublish).toBe(true)
    const rule = env.server.control.inject({
      match: { method: 'PUT', path: new RegExp(`/refs/${a.deviceId}\\.json$`) },
      action: { type: 'status', status: 500 },
    })
    await expect(sync(a)).rejects.toThrow()
    rule.dispose()
    expect(notBusy(await sync(a)).action).toBe('uploaded')
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    await inv(env, [a, b])
    expectRevisionImmutable(env.server.log)
    expectNoViolations(env.server)
  })
})

describe('N-07 多源隔离与密封状态；错误消息不含明文/口令', () => {
  it('不同源/口令经不同 seal 密钥落盘无明文、互不串解；错误消息不泄漏哨兵或口令', async () => {
    // 说明：库锁态零网络/零落盘由宿主调度与解锁门控保证（应用集成 Task 13/14 范围）；
    // 本引擎层测试覆盖密封状态落盘、跨源/跨口密钥域隔离与错误消息脱敏。
    const stateStorage1 = createMemoryStorage()
    const stateStorage2 = createMemoryStorage()
    const splitStorage = (vaultStore: StorageAdapter, stateStore: StorageAdapter): StorageAdapter => ({
      get: (key) => (key === VAULT_KEY ? vaultStore.get(key) : stateStore.get(key)),
      set: (key, value) => (key === VAULT_KEY ? vaultStore.set(key, value) : stateStore.set(key, value)),
      delete: (key) => (key === VAULT_KEY ? vaultStore.delete(key) : stateStore.delete(key)),
    })
    const env1 = await makeEnv({ password: '口令一' })
    const env2 = await makeEnv({ password: '口令二' })
    const p1 = env1.addPeer('p1', {
      storage: splitStorage(createMemoryStorage(), stateStorage1),
      sourceId: 'src1',
      deviceId: 'dev-1',
    })
    const p2 = env2.addPeer('p2', {
      storage: splitStorage(createMemoryStorage(), stateStorage2),
      sourceId: 'src2',
      deviceId: 'dev-2',
    })
    const seal1 = makeSeal('seal-key-one')
    const seal2 = makeSeal('seal-key-two')
    const sentinel = 'SENTINEL-MULTISOURCE-SECRET'
    await p1.writeVault(mkVault([mkEntry('e1', { issuer: sentinel, secret: 'JBSWY3DPEHPK3PXP' })]))
    await p2.writeVault(mkVault([mkEntry('e2', { issuer: 'other-source' })]))
    const r1 = notBusy(await p1.sync(sealedStateOverrides(p1, seal1)))
    const r2 = notBusy(await p2.sync(sealedStateOverrides(p2, seal2)))
    // 各自状态仅能被自身 seal 密钥解开，按源隔离、互不污染
    const s1 = await loadVersionedSyncState(stateStorage1, 'src1', seal1)
    const s2 = await loadVersionedSyncState(stateStorage2, 'src2', seal2)
    expect(s1.localHead).toBe(r1.state.localHead)
    expect(s2.localHead).toBe(r2.state.localHead)
    expect(s1.headDoc!.vault.entries.some((e) => e.uuid === 'e1')).toBe(true)
    expect(s2.headDoc!.vault.entries.some((e) => e.uuid === 'e2')).toBe(true)
    // 用对方的 seal 密钥无法解开（回落空状态，互不串解/不泄漏）
    await expect(loadVersionedSyncState(stateStorage1, 'src1', seal2)).resolves.toEqual(
      expect.objectContaining({ localHead: null }),
    )
    await expect(loadVersionedSyncState(stateStorage2, 'src2', seal1)).resolves.toEqual(
      expect.objectContaining({ localHead: null }),
    )
    // 本地存储原文无哨兵/口令/密钥明文
    for (const [storage, forbidden] of [
      [stateStorage1, [sentinel, '口令一', '口令二', 'JBSWY3DPEHPK3PXP', 'seal-key-one']],
      [stateStorage2, [sentinel, '口令一', '口令二', 'JBSWY3DPEHPK3PXP', 'seal-key-two']],
    ] as const) {
      const raw = await storage.get(VERSIONED_SYNC_STATE_KEY)
      expect(raw).not.toBeNull()
      for (const secret of forbidden) expect(raw!).not.toContain(secret)
    }
    // 跨源修订口令不通用：env2 口令解 env1 修订失败
    const rev1Bytes = env1.server.readObject(`${env1.root}/revisions/${r1.state.localHead}.rev`)!
    await expect(decodeRevisionDoc(rev1Bytes, '口令二', r1.state.localHead ?? undefined)).rejects.toThrow()
    await expect(decodeRevisionDoc(rev1Bytes, '口令一', r1.state.localHead ?? undefined)).resolves.toBeDefined()
    // 错误消息不含哨兵明文/口令
    const p3 = env1.addPeer('p3', { storage: createMemoryStorage(), sourceId: 'src3', deviceId: 'dev-3', password: '错误口令' })
    let err: unknown
    try {
      await p3.sync()
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(Error)
    const msg = (err as Error).message
    expect(msg).not.toContain(sentinel)
    expect(msg).not.toContain('口令一')
    expect(msg).not.toContain('错误口令')
    expect(msg).not.toContain(p3.cred.password)
  })
  it('同存储多 sourceId（同一密封域）按源隔离、互不污染；原始存储无明文', async () => {
    const sharedState = createMemoryStorage()
    const splitStorage = (vaultStore: StorageAdapter): StorageAdapter => ({
      get: (key) => (key === VAULT_KEY ? vaultStore.get(key) : sharedState.get(key)),
      set: (key, value) => (key === VAULT_KEY ? vaultStore.set(key, value) : sharedState.set(key, value)),
      delete: (key) => (key === VAULT_KEY ? vaultStore.delete(key) : sharedState.delete(key)),
    })
    const envA = await makeEnv({ password: '口令甲' })
    const envB = await makeEnv({ password: '口令乙' })
    const pA = envA.addPeer('pa', {
      storage: splitStorage(createMemoryStorage()),
      sourceId: 'srcA',
      deviceId: 'dev-a1',
    })
    const pB = envB.addPeer('pb', {
      storage: splitStorage(createMemoryStorage()),
      sourceId: 'srcB',
      deviceId: 'dev-b1',
    })
    const sharedSeal = makeSeal('shared-dek')
    const sentinel = 'SENTINEL-SHARED-BAG-ONLY'
    await pA.writeVault(mkVault([mkEntry('a1', { issuer: sentinel })]))
    await pB.writeVault(mkVault([mkEntry('b1', { issuer: 'source-b' })]))
    const rA = notBusy(await pA.sync(sealedStateOverrides(pA, sharedSeal)))
    const rB = notBusy(await pB.sync(sealedStateOverrides(pB, sharedSeal)))
    const sA = await loadVersionedSyncState(sharedState, 'srcA', sharedSeal)
    const sB = await loadVersionedSyncState(sharedState, 'srcB', sharedSeal)
    expect(sA.localHead).toBe(rA.state.localHead)
    expect(sB.localHead).toBe(rB.state.localHead)
    expect(sA.headDoc!.vault.entries.map((e) => e.uuid)).toEqual(['a1'])
    expect(sB.headDoc!.vault.entries.map((e) => e.uuid)).toEqual(['b1'])
    await expect(loadVersionedSyncState(sharedState, 'missing', sharedSeal)).resolves.toEqual(
      expect.objectContaining({ localHead: null }),
    )
    await expect(loadVersionedSyncState(sharedState, 'srcA', makeSeal('wrong-dek'))).resolves.toEqual(
      expect.objectContaining({ localHead: null }),
    )
    const raw = await sharedState.get(VERSIONED_SYNC_STATE_KEY)
    expect(raw).not.toBeNull()
    for (const secret of [sentinel, '口令甲', '口令乙', 'JBSWY3DPEHPK3PXP', 'shared-dek']) {
      expect(raw!).not.toContain(secret)
    }
  })

})
