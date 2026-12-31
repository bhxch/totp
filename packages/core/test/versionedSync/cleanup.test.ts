// packages/core/test/versionedSync/cleanup.test.ts
// Task 8：历史清理 P-02 / GC 行为（默认窗口 64、多当前头、幂等、list 滞后跳过、删除失败容忍）。
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OtpEntry, Tag, Vault } from '../../src/model'
import type { RevisionDoc, SyncStore, VersionedSyncState } from '../../src/sync/versioned/types'
import { REV_PREFIX } from '../../src/sync/versioned/keys'
import { aesGcmEncrypt, bytesToBase64, deriveKek, randomBytes } from '../../src/crypto/aesgcm'
import { docMeta } from '../../src/sync/versioned/localCommit'
import { normalizeRevisionDoc, serializeRef } from '../../src/sync/versioned/revisionDoc'
import { snapshotFromVault } from '../../src/sync/versioned/stamps'
import {
  createSyncEnv,
  edit,
  sync,
  converged,
  type SyncEnv,
  type SyncPeer,
} from './helpers/syncFixture'
import { expectNoViolations, expectZeroWrite } from './helpers/webdavAssertions'

const envs: SyncEnv[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const env of envs.splice(0)) await env.close()
})


/** 种子修订专用：使用 envelope 允许的最低 KDF 钳制参数（m=1024/t=1/p=1）快速生成合法密文，避免测试大量 Argon2 耗时。 */
async function encodeRevisionWithMinimalKdf(doc: RevisionDoc, password: string): Promise<Uint8Array> {
  const plain = JSON.stringify(doc)
  const salt = randomBytes(16)
  const dek = randomBytes(32)
  const kek = await deriveKek(password, salt, { m: 1024, t: 1, p: 1 })
  const wrapNonce = randomBytes(12)
  const wrappedDek = await aesGcmEncrypt(kek, dek, wrapNonce)
  const dataNonce = randomBytes(12)
  const ciphertext = await aesGcmEncrypt(dek, new TextEncoder().encode(plain), dataNonce)
  const envelope = {
    v: 2,
    kdf: { alg: 'argon2id', profile: 'fast', m: 1024, t: 1, p: 1, salt: bytesToBase64(salt) },
    wrapNonce: bytesToBase64(wrapNonce),
    wrappedDek: bytesToBase64(wrappedDek),
    aead: 'aes-256-gcm',
    dataNonce: bytesToBase64(dataNonce),
    ciphertext: bytesToBase64(ciphertext),
  }
  return new TextEncoder().encode(JSON.stringify(envelope))
}

async function makeEnv(): Promise<SyncEnv> {
  const env = await createSyncEnv()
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

function mkVault(entries: OtpEntry[] = [], tags: Tag[] = []): Vault {
  return { version: 2, entries, tags, updatedAt: 1000 }
}

function notBusy<T extends { action: string }>(r: T): Exclude<T, { action: 'busy' }> {
  if (r.action === 'busy') throw new Error('unexpected busy')
  return r as Exclude<T, { action: 'busy' }>
}

function hasRevision(env: SyncEnv, id: string): boolean {
  return env.server.readObject(`${env.root}/revisions/${id}.rev`) !== null
}

function deleteCount(env: SyncEnv, mark: number): number {
  return env.server.since(mark).filter((e) => e.method === 'DELETE').length
}

function committedDeleteCount(env: SyncEnv, mark: number): number {
  return env.server.since(mark).filter((e) => e.method === 'DELETE' && e.committed).length
}

/** 普通链：root + commits-1 次编辑同步（默认窗口 64 下小历史不触发清理，保留全部节点）。 */
async function makeChainEnv(commits: number): Promise<{ env: SyncEnv; a: SyncPeer; ids: string[] }> {
  const env = await makeEnv()
  const a = env.addPeer('a')
  await a.writeVault(mkVault([mkEntry('o', { note: 'round-0' })]))
  const first = notBusy(await sync(a))
  const ids = [first.newRevisionId!]
  for (let i = 1; i < commits; i++) {
    await edit(a, (v) => {
      const o = v.entries[0]!
      o.note = `round-${i}`
      v.updatedAt = 1000 + i
    })
    const r = notBusy(await sync(a))
    ids.push(r.newRevisionId!)
  }
  return { env, a, ids }
}

describe('P-02 默认 HISTORY_WINDOW=64 清理：多代历史 + 保护当前头/窗口内修订 + 幂等', () => {
  it('66 代链默认窗口精确保留最近 64 代（n01..n65）与头，删除 n00；二次同步零 DELETE', { timeout: 60_000 }, async () => {
    const env = await makeEnv()
    const seedVault = mkVault([mkEntry('seed')])
    const snap = snapshotFromVault(seedVault, { logicalTime: 1, deviceId: 'dev-seed' })
    const ids = Array.from({ length: 66 }, (_, i) => `n${String(i).padStart(2, '0')}`)
    let lastDoc: RevisionDoc | null = null
    for (let i = 0; i < ids.length; i++) {
      const doc: RevisionDoc = {
        format: 1,
        id: ids[i]!,
        parents: i === 0 ? [] : [ids[i - 1]!],
        deviceId: 'dev-seed',
        generation: i + 1,
        logicalTime: i + 1,
        createdAt: 1000 + i,
        ...snap,
      }
      const bytes = await encodeRevisionWithMinimalKdf(doc, env.password)
      env.server.seedObject(`${env.root}/revisions/${doc.id}.rev`, bytes)
      lastDoc = doc
    }
    const head = normalizeRevisionDoc(lastDoc!)
    env.server.seedObject(`${env.root}/refs/dev-a.json`, serializeRef(head.id, 1))
    const a = env.addPeer('a', { deviceId: 'dev-a' })
    await a.writeVault(head.vault)
    const state: VersionedSyncState = {
      format: 1,
      localHead: head.id,
      headDoc: head,
      workingMeta: docMeta(head),
      legacyImportedHash: null,
      pendingPublish: false,
    }
    await a.writeState(state)
    env.server.control.protectDeletes(
      { method: 'DELETE', path: /\/revisions\/n(0[1-9]|[1-5]\d|6[0-5])\.rev$/ },
      '保护当前头与窗口内修订',
    )
    const res = notBusy(await sync(a))
    expect(res.action).toBe('in-sync')
    expect(hasRevision(env, ids[0]!)).toBe(false)
    for (const id of ids.slice(1)) expect(hasRevision(env, id), `${id} 应保留`).toBe(true)
    // 二次同步：已收敛（65 ≤ 窗口+1），零 DELETE、零写
    const mark = env.server.mark()
    const again = notBusy(await sync(a))
    expect(again.action).toBe('in-sync')
    expectZeroWrite(env.server, mark)
    expect(deleteCount(env, mark)).toBe(0)
    expectNoViolations(env.server)
  })
})

describe('P-02 多当前头 + 小窗口清理与幂等', () => {
  it('多 ref 头的窗口并集保留；窗口外旧修订删除；再清理零 DELETE；旧端同步仍可收敛', async () => {
    const { env, a, ids } = await makeChainEnv(5)
    const b = env.addPeer('b')
    expect(notBusy(await sync(b)).action).toBe('downloaded')
    await edit(b, (v) => { v.entries.push(mkEntry('y', { order: 1 })); v.updatedAt = 2001 })
    // B 本地提交 LB（父 r4）+ 小窗口清理：头 = [r4(A ref), LB(B ref)]，窗口 2 并集保留 r2,r3,r4,LB
    const rb = notBusy(await b.sync({ historyWindow: 2 }))
    expect(rb.action).toBe('uploaded')
    const lb = rb.newRevisionId!
    expect(hasRevision(env, ids[0]!)).toBe(false)
    expect(hasRevision(env, ids[1]!)).toBe(false)
    for (const id of [ids[2]!, ids[3]!, ids[4]!, lb]) {
      expect(hasRevision(env, id), `${id} 应在多当前头窗口并集内保留`).toBe(true)
    }
    // B 再同步（in-sync）：无新增清理目标 → 零 DELETE
    const mark = env.server.mark()
    expect(notBusy(await b.sync({ historyWindow: 2 })).action).toBe('in-sync')
    expect(deleteCount(env, mark)).toBe(0)
    expect(env.server.readObject(`${env.root}/refs/${b.deviceId}.json`)).not.toBeNull()
    // A 同步：快进到 LB 后稳定，再次同步零写
    expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('downloaded')
    await b.sync({ historyWindow: 2 })
    const mark2 = env.server.mark()
    expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
    expect(notBusy(await b.sync({ historyWindow: 2 })).action).toBe('in-sync')
    expectZeroWrite(env.server, mark2)
    expect(await converged([a, b])).toBe(true)
    expectNoViolations(env.server)
  })
})

describe('GC list 滞后/隐藏安全', () => {
  it('本端 ref 暂不可见（hideFromList）时跳过清理不误删；恢复可见后正常清理', async () => {
    const { env, a, ids } = await makeChainEnv(5)
    env.server.control.hideFromList(`${env.root}/refs/${a.deviceId}.json`, 1)
    const mark = env.server.mark()
    const res = notBusy(await a.sync({ historyWindow: 2 }))
    expect(res.action).toBe('in-sync')
    expect(deleteCount(env, mark)).toBe(0)
    expect(hasRevision(env, ids[0]!)).toBe(true)
    expect(hasRevision(env, ids[1]!)).toBe(true)
    // 恢复可见：窗口 2 保留 r2..r4，清理 r0,r1
    const res2 = notBusy(await a.sync({ historyWindow: 2 }))
    expect(res2.action).toBe('in-sync')
    expect(hasRevision(env, ids[0]!)).toBe(false)
    expect(hasRevision(env, ids[1]!)).toBe(false)
    for (const id of ids.slice(2)) expect(hasRevision(env, id)).toBe(true)
    const mark2 = env.server.mark()
    expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
    expect(deleteCount(env, mark2)).toBe(0)
  })

  it('清理轮次修订列表含无法解析对象：告警并跳过本轮清理（零 DELETE，不删坏对象）；移除后恢复清理', async () => {
    const { env, a, ids } = await makeChainEnv(5)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    env.server.seedObject(`${env.root}/revisions/bad-garbage.rev`, new Uint8Array([1, 2, 3, 4]))
    const mark = env.server.mark()
    const res = notBusy(await a.sync({ historyWindow: 2 }))
    expect(res.action).toBe('in-sync')
    expect(deleteCount(env, mark)).toBe(0)
    expect(warn).toHaveBeenCalled()
    expect(warn.mock.calls.map((c) => c.map(String).join(' ')).some((m) => m.includes('清理跳过'))).toBe(true)
    expect(hasRevision(env, ids[0]!)).toBe(true)
    expect(env.server.readObject(`${env.root}/revisions/bad-garbage.rev`)).not.toBeNull()
    env.server.deleteObject(`${env.root}/revisions/bad-garbage.rev`)
    expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
    expect(hasRevision(env, ids[0]!)).toBe(false)
    expect(hasRevision(env, ids[1]!)).toBe(false)
  })
})

describe('GC 触发时机（含 pending 上传）与删除失败容忍（F-10）', () => {
  it('pull pending 后在 apply 补发布成功时触发清理；pending 修订与头保持', async () => {
    const { env, a, ids } = await makeChainEnv(5)
    await edit(a, (v) => { v.entries[0]!.note = 'pending-cleanup'; v.updatedAt = 3000 })
    const pulled = notBusy(await a.sync({ mode: 'pull' }))
    expect(pulled.state.pendingPublish).toBe(true)
    const pendingId = pulled.state.localHead!
    expect(hasRevision(env, pendingId)).toBe(false)
    const mark = env.server.mark()
    const applied = notBusy(await a.sync({ historyWindow: 2 }))
    expect(applied.action).toBe('uploaded')
    expect(applied.state.pendingPublish).toBe(false)
    expect(hasRevision(env, pendingId)).toBe(true)
    // 头 = pendingId（父 r4）：窗口 2 保留 pending, r4, r3；删除 r0,r1,r2
    for (const id of ids.slice(0, 3)) expect(hasRevision(env, id), `${id} 应被清理`).toBe(false)
    for (const id of [...ids.slice(3), pendingId]) expect(hasRevision(env, id), `${id} 应保留`).toBe(true)
    expect(env.server.since(mark).filter((e) => e.method === 'DELETE').length).toBeGreaterThan(0)
    const mark2 = env.server.mark()
    expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
    expect(deleteCount(env, mark2)).toBe(0)
  })

  it('F-10 DELETE 500 / 404 / 断连：本轮同步结论与状态不受影响，后续轮完成清理且不误删头/窗口', async () => {
    // 500（提交前）：清理中止、对象保留；重试完成清理
    {
      const { env, a, ids } = await makeChainEnv(5)
      const stateBefore = await a.readState()
      let rule = env.server.control.inject({
        match: { method: 'DELETE', path: `${env.root}/revisions/${ids[0]}.rev` },
        action: { type: 'status', status: 500 },
      })
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const mark = env.server.mark()
      expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
      rule.dispose()
      expect(committedDeleteCount(env, mark)).toBe(0)
      expect(await a.readState()).toEqual(stateBefore)
      expect(warn).toHaveBeenCalled()
      expect(hasRevision(env, ids[0]!)).toBe(true)
      expect(hasRevision(env, ids[1]!)).toBe(true)
      expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
      expect(hasRevision(env, ids[0]!)).toBe(false)
      expect(hasRevision(env, ids[1]!)).toBe(false)
      for (const id of ids.slice(2)) expect(hasRevision(env, id)).toBe(true)
    }
    // 404（对象已不可见/已被删）：幂等容忍，不破坏本轮结论
    {
      const { env, a, ids } = await makeChainEnv(5)
      const rule = env.server.control.inject({
        match: { method: 'DELETE', path: `${env.root}/revisions/${ids[0]}.rev` },
        action: { type: 'status', status: 404 },
      })
      const mark = env.server.mark()
      expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
      rule.dispose()
      expect(env.server.since(mark).some((e) => e.method === 'DELETE')).toBe(true)
      // 404 未实际删除 r0；下一轮正常清理
      expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
      expect(hasRevision(env, ids[0]!)).toBe(false)
      expect(hasRevision(env, ids[1]!)).toBe(false)
    }
    // 断连：清理失败被吞掉告警，后续轮清理
    {
      const { env, a, ids } = await makeChainEnv(5)
      const rule = env.server.control.inject({
        match: { method: 'DELETE', path: `${env.root}/revisions/${ids[0]}.rev` },
        action: { type: 'dropConnection' },
      })
      const mark = env.server.mark()
      expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
      rule.dispose()
      expect(committedDeleteCount(env, mark)).toBe(0)
      expect(hasRevision(env, ids[0]!)).toBe(true)
      expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
      expect(hasRevision(env, ids[0]!)).toBe(false)
      expect(hasRevision(env, ids[1]!)).toBe(false)
      expectNoViolations(env.server)
    }
  })
})

describe('GC 边界与容错', () => {
  it('historyWindow 非有限值按 0 处理：只保留当前头', async () => {
    const { env, a, ids } = await makeChainEnv(4)
    const res = notBusy(await a.sync({ historyWindow: Number.NaN }))
    expect(res.action).toBe('in-sync')
    for (const id of ids.slice(0, 3)) expect(hasRevision(env, id), `${id} 应被清理`).toBe(false)
    expect(hasRevision(env, ids[3]!)).toBe(true)
    const mark = env.server.mark()
    expect(notBusy(await a.sync({ historyWindow: 0 })).action).toBe('in-sync')
    expect(deleteCount(env, mark)).toBe(0)
  })

  it('GC 外层 list 抛错：告警跳过清理，不影响本轮同步结论/状态', async () => {
    const { env, a } = await makeChainEnv(3)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const stateBefore = await a.readState()
    const store: SyncStore = {
      list: async (prefix) => {
        if (prefix === REV_PREFIX) throw new Error('list boom')
        return a.store.list(prefix)
      },
      get: (k) => a.store.get(k),
      put: (k, d) => a.store.put(k, d),
      delete: (k) => a.store.delete(k),
    }
    const mark = env.server.mark()
    const res = notBusy(await a.sync({ store, historyWindow: 0 }))
    expect(res.action).toBe('in-sync')
    expect(await a.readState()).toEqual(stateBefore)
    expectZeroWrite(env.server, mark)
    expect(warn.mock.calls.map((c) => c.map(String).join(' ')).some((m) => m.includes('清理跳过：list boom'))).toBe(true)
  })

  it('GC 忽略非 .rev/非法 key/列出后消失的修订；DELETE 抛 404 状态继续清理其余', async () => {
    const { env, a, ids } = await makeChainEnv(5)
    const seenDelete: string[] = []
    const weird = [
      'revisions/readme.txt',
      'revisions/a/b.rev',
      'revisions/%2e%2e.rev',
      'other/x.rev',
      'revisions/ghost.rev',
    ]
    const store: SyncStore = {
      list: async (prefix) => {
        const keys = await a.store.list(prefix)
        return prefix === REV_PREFIX ? [...keys, ...weird] : keys
      },
      get: async (key) => {
        if (key === 'revisions/ghost.rev') return null
        return a.store.get(key)
      },
      put: (k, d) => a.store.put(k, d),
      delete: async (key) => {
        seenDelete.push(key)
        if (key === `revisions/${ids[0]}.rev`) {
          throw Object.assign(new Error('not found'), { status: 404 })
        }
        await a.store.delete(key)
      },
    }
    const res = notBusy(await a.sync({ store, historyWindow: 2 }))
    expect(res.action).toBe('in-sync')
    // r0 因 404 假失败保留；r1 被正常删除；其余窗口内保留
    expect(hasRevision(env, ids[0]!)).toBe(true)
    expect(hasRevision(env, ids[1]!)).toBe(false)
    for (const id of ids.slice(2)) expect(hasRevision(env, id)).toBe(true)
    for (const key of seenDelete) {
      expect(weird.includes(key), `不应删除非法/怪 key ${key}`).toBe(false)
      expect([`revisions/${ids[0]}.rev`, `revisions/${ids[1]}.rev`]).toContain(key)
    }
    expect(seenDelete.slice().sort()).toEqual(
      [`revisions/${ids[0]}.rev`, `revisions/${ids[1]}.rev`].sort(),
    )
    // 正常 store 下一轮补删 r0
    expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
    expect(hasRevision(env, ids[0]!)).toBe(false)
  })

  it('本端 ref 存在但不可解析（ownRefHead 为 null）：跳过清理；修复 ref 后恢复清理', async () => {
    const { env, a, ids } = await makeChainEnv(5)
    const ownRefPath = `${env.root}/refs/${a.deviceId}.json`
    const goodRef = env.server.readObject(ownRefPath)!
    env.server.seedObject(ownRefPath, '{bad ref')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const mark = env.server.mark()
    expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
    expect(deleteCount(env, mark)).toBe(0)
    expect(hasRevision(env, ids[0]!)).toBe(true)
    expect(hasRevision(env, ids[1]!)).toBe(true)
    expect(warn).toHaveBeenCalled()
    env.server.seedObject(ownRefPath, goodRef)
    expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
    expect(hasRevision(env, ids[0]!)).toBe(false)
    expect(hasRevision(env, ids[1]!)).toBe(false)
  })
})
