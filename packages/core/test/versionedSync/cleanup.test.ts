// packages/core/test/versionedSync/cleanup.test.ts
// Task 8：历史清理 P-02 / GC 行为（默认窗口 64、多当前头、幂等、list 滞后跳过、删除失败容忍）。
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OtpEntry, Tag, Vault } from '../../src/model'
import type { RevisionDoc, SyncStore, VersionedSyncState } from '../../src/sync/versioned/types'
import { REV_PREFIX } from '../../src/sync/versioned/keys'
import { versionedHistoryWindowFor } from '../../src/sync/versioned/historyWindow'
import { aesGcmEncrypt, bytesToBase64, deriveKek, randomBytes } from '../../src/crypto/aesgcm'
import { docMeta } from '../../src/sync/versioned/localCommit'
import { normalizeRevisionDoc, parseRef, serializeRef } from '../../src/sync/versioned/revisionDoc'
import { snapshotFromVault } from '../../src/sync/versioned/stamps'
import {
  createSyncEnv,
  edit,
  sync,
  converged,
  type SyncEnv,
  type SyncPeer,
} from './helpers/syncFixture'
import { expectNoViolations, expectZeroWrite, putCounts } from './helpers/webdavAssertions'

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
  it('66 代链默认窗口精确保留头 + 最近 64 代祖先（n01..n65），删除 n00；二次同步零 DELETE', { timeout: 60_000 }, async () => {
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
      pendingApplyDoc: null,
      pendingApplyBaseHash: null,
      pendingApplyLegacyHash: null,
      gcUndecodableSeen: [],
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
    // 二次同步：稳态复用 GC 缓存，零修订 GET、零 DELETE、零写
    const mark = env.server.mark()
    const again = notBusy(await sync(a))
    expect(again.action).toBe('in-sync')
    expectZeroWrite(env.server, mark)
    expect(env.server.since(mark).some((e) => e.method === 'GET' && e.path.includes('/revisions/'))).toBe(false)
    expect(deleteCount(env, mark)).toBe(0)
    expectNoViolations(env.server)
  })
})

describe('provider 差异化历史窗口（Gist 300 文件限制）', () => {
  it('versionedHistoryWindowFor：Gist 24，其他 64；30 代链按 Gist 窗口清理窗口外旧修订且文件数远低于 300', async () => {
    expect(versionedHistoryWindowFor('gist')).toBe(24)
    for (const provider of ['webdav', 's3', 'gdrive', 'onedrive']) {
      expect(versionedHistoryWindowFor(provider)).toBe(64)
    }
    const env = await makeEnv()
    const seedVault = mkVault([mkEntry('seed')])
    const snap = snapshotFromVault(seedVault, { logicalTime: 1, deviceId: 'dev-seed' })
    const ids = Array.from({ length: 30 }, (_, i) => `g${String(i).padStart(2, '0')}`)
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
      env.server.seedObject(`${env.root}/revisions/${doc.id}.rev`, await encodeRevisionWithMinimalKdf(doc, env.password))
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
      pendingApplyDoc: null,
      pendingApplyBaseHash: null,
      pendingApplyLegacyHash: null,
      gcUndecodableSeen: [],
    }
    await a.writeState(state)
    const res = notBusy(await sync(a, { historyWindow: versionedHistoryWindowFor('gist') }))
    expect(res.action).toBe('in-sync')
    // head gen30, window24 → 深度 0..24 保留 g05..g29；g00..g04 窗口外清理
    for (let i = 0; i < 5; i++) expect(hasRevision(env, ids[i]!), `${ids[i]} 应被清理`).toBe(false)
    for (let i = 5; i < 30; i++) expect(hasRevision(env, ids[i]!), `${ids[i]} 应保留`).toBe(true)
    const revKeys = env.server.listKeys(`${env.root}/revisions/`).filter((k) => k.endsWith('.rev'))
    expect(revKeys.length).toBeLessThanOrEqual(25)
    // 修订文件 + refs 总数远低于 Gist 单 gist 300 文件硬限制
    expect(revKeys.length + 1).toBeLessThan(300)
    // 稳态再次同步零 DELETE
    const mark = env.server.mark()
    expect(notBusy(await sync(a, { historyWindow: versionedHistoryWindowFor('gist') })).action).toBe('in-sync')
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
    // B 本地提交 LB（父 r4）并在同轮清理：头 = [r4(A ref), LB(B ref)]，窗口 2 并集保留 r2,r3,r4,LB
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

  it('坏孤儿与窗口外有效垃圾可清：坏孤儿首次 GC 只登记不删（防误删半成品），下次 GC 确认仍不可解才删除不永久阻塞', async () => {
    const { env, a, ids } = await makeChainEnv(5)
    const badPath = `${env.root}/revisions/bad-garbage.rev`
    env.server.seedObject(badPath, new Uint8Array([1, 2, 3, 4]))
    // 有效窗口外旧孤儿（generation=1，小于 headGen-window=3）
    const orphanSnap = snapshotFromVault(mkVault([mkEntry('orphan-entry')]), { logicalTime: 1, deviceId: 'dev-orphan' })
    const orphanDoc: RevisionDoc = {
      format: 1,
      id: 'orphan-old',
      parents: [],
      deviceId: 'dev-orphan',
      generation: 1,
      logicalTime: 1,
      createdAt: 1,
      ...orphanSnap,
    }
    const orphanPath = `${env.root}/revisions/orphan-old.rev`
    env.server.seedObject(orphanPath, await encodeRevisionWithMinimalKdf(orphanDoc, env.password))
    const mark = env.server.mark()
    const res = notBusy(await a.sync({ historyWindow: 2 }))
    expect(res.action).toBe('in-sync')
    expect(hasRevision(env, ids[0]!)).toBe(false)
    expect(hasRevision(env, ids[1]!)).toBe(false)
    for (const id of ids.slice(2)) expect(hasRevision(env, id)).toBe(true)
    // 首次观察：坏孤儿登记到 gcUndecodableSeen 但本轮不删；有效窗口外旧孤儿正常清理
    expect(env.server.readObject(badPath)).not.toBeNull()
    expect(env.server.readObject(orphanPath)).toBeNull()
    expect(res.state.gcUndecodableSeen).toEqual(['bad-garbage'])
    expect((await a.readState()).gcUndecodableSeen).toEqual(['bad-garbage'])
    expect(env.server.since(mark).some((e) => e.method === 'GET' && e.path.includes('bad-garbage'))).toBe(true)
    // 后续 GC 轮再次确认仍不可解 → 删除坏孤儿并清空登记，不让坏孤儿永久阻塞清理
    const mark2 = env.server.mark()
    expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
    expect(env.server.readObject(badPath)).toBeNull()
    expect(deleteCount(env, mark2)).toBe(1)
    expect((await a.readState()).gcUndecodableSeen).toEqual([])
    // 再下一轮稳态零 DELETE
    const mark3 = env.server.mark()
    expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
    expect(deleteCount(env, mark3)).toBe(0)
    expectNoViolations(env.server)
  })

  it('在途半成品/瞬时损坏修订：首次 GC 保留并登记；补齐为有效窗口内修订后第二次 GC 保留且清空登记', async () => {
    const { env, a, ids } = await makeChainEnv(5)
    const partialPath = `${env.root}/revisions/partial-rev.rev`
    env.server.seedObject(partialPath, new Uint8Array([7, 7, 7]))
    const mark = env.server.mark()
    const res = notBusy(await a.sync({ historyWindow: 2 }))
    expect(res.action).toBe('in-sync')
    expect(env.server.readObject(partialPath)).not.toBeNull()
    expect(res.state.gcUndecodableSeen).toEqual(['partial-rev'])
    expect(env.server.since(mark).some((e) => e.method === 'DELETE' && e.path.includes('partial-rev'))).toBe(false)
    // 其他窗口外旧修订 r0/r1 仍正常清理
    expect(hasRevision(env, ids[0]!)).toBe(false)
    expect(hasRevision(env, ids[1]!)).toBe(false)
    // 在途修订补齐为合法窗口边界代际（gen3 == headGen5 - window2）：第二次 GC 可解码 → 受保护保留
    const completed: RevisionDoc = {
      format: 1,
      id: 'partial-rev',
      parents: [],
      deviceId: 'dev-other',
      generation: 3,
      logicalTime: 3,
      createdAt: 1,
      ...snapshotFromVault(mkVault([mkEntry('o')]), { logicalTime: 3, deviceId: 'dev-other' }),
    }
    env.server.seedObject(partialPath, await encodeRevisionWithMinimalKdf(completed, env.password))
    const res2 = notBusy(await a.sync({ historyWindow: 2 }))
    expect(res2.action).toBe('in-sync')
    expect(env.server.readObject(partialPath)).not.toBeNull()
    expect(res2.state.gcUndecodableSeen).toEqual([])
    expect((await a.readState()).gcUndecodableSeen).toEqual([])
  })

  it('坏孤儿确认删除失败（非 404）：gcUndecodableSeen 保留确认态，重试成功后移除且无需再两轮确认', async () => {
    const { env, a } = await makeChainEnv(5)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const badPath = `${env.root}/revisions/bad-delete.rev`
    env.server.seedObject(badPath, new Uint8Array([1, 2, 3]))
    expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
    expect((await a.readState()).gcUndecodableSeen).toEqual(['bad-delete'])
    const rule = env.server.control.inject({
      match: { method: 'DELETE', path: badPath },
      action: { type: 'status', status: 500 },
    })
    expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
    expect(env.server.readObject(badPath)).not.toBeNull()
    // 删除失败：确认态保留（不丢失，下轮直接重试删除而非重新两轮确认）
    expect((await a.readState()).gcUndecodableSeen).toEqual(['bad-delete'])
    expect(warn.mock.calls.map((c) => c.map(String).join(' ')).some((m) => m.includes('清理删除失败'))).toBe(true)
    rule.dispose()
    const mark = env.server.mark()
    expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
    expect(env.server.readObject(badPath)).toBeNull()
    expect(deleteCount(env, mark)).toBe(1)
    expect((await a.readState()).gcUndecodableSeen).toEqual([])
  })

  it('可达路径上修订损坏：保守中止本轮清理（零 DELETE、不删坏对象），修复后恢复清理', async () => {
    const { env, a, ids } = await makeChainEnv(5)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const parentPath = `${env.root}/revisions/${ids[3]}.rev`
    const original = env.server.readObject(parentPath)!
    env.server.corruptObject(parentPath, (d) => {
      d[0] = d[0]! ^ 0xff
      return d
    })
    const mark = env.server.mark()
    const res = notBusy(await a.sync({ historyWindow: 2 }))
    expect(res.action).toBe('in-sync')
    expect(deleteCount(env, mark)).toBe(0)
    expect(warn.mock.calls.map((c) => c.map(String).join(' ')).some((m) => m.includes('清理跳过'))).toBe(true)
    for (const id of ids) expect(hasRevision(env, id), `${id} 应保留`).toBe(true)
    expect(env.server.readObject(parentPath)).not.toBeNull()
    // 修复后正常清理窗口外 r0,r1
    env.server.seedObject(parentPath, original)
    expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
    expect(hasRevision(env, ids[0]!)).toBe(false)
    expect(hasRevision(env, ids[1]!)).toBe(false)
    for (const id of ids.slice(2)) expect(hasRevision(env, id)).toBe(true)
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

  it('F-10 DELETE 500 / 404 / 断连：本轮同步结论与状态不受影响，后续轮完成清理且不误删头/窗口', { timeout: 15_000 }, async () => {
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
    const ghostKey = 'revisions/ghost.rev'
    const weird = [
      'revisions/readme.txt',
      'revisions/a/b.rev',
      'revisions/%2e%2e.rev',
      'other/x.rev',
      ghostKey,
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
      expect(!weird.includes(key), `不应删除非法/怪 key ${key}`).toBe(true)
      expect([`revisions/${ids[0]}.rev`, `revisions/${ids[1]}.rev`]).toContain(key)
    }
    expect(seenDelete.slice().sort()).toEqual(
      [`revisions/${ids[0]}.rev`, `revisions/${ids[1]}.rev`].sort(),
    )
    // 列出后 get 返回 null 的 ghost 修订被跳过不删除
    expect(env.server.readObject(`${env.root}/${ghostKey}`)).toBeNull()
    // 正常 store 下一轮补删 r0
    expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
    expect(hasRevision(env, ids[0]!)).toBe(false)
  })

  it('本端 ref 存在但不可解析：本轮自愈补写 ref（ownRefWritten）后同轮清理窗口外旧修订', async () => {
    const { env, a, ids } = await makeChainEnv(5)
    const ownRefPath = `${env.root}/refs/${a.deviceId}.json`
    env.server.seedObject(ownRefPath, '{bad ref')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const mark = env.server.mark()
    const res = notBusy(await a.sync({ historyWindow: 2 }))
    expect(res.action).toBe('in-sync')
    expect(warn).toHaveBeenCalled()
    // 自愈补写本端 ref 指向当前头；随后 GC 同轮执行（不因本轮写过 ref 而跳过）
    expect(parseRef(env.server.readObject(ownRefPath)!)!.head).toBe(res.state.localHead)
    expect(putCounts(env.server.since(mark), new RegExp(`/refs/${a.deviceId}\\.json`))).toEqual({
      [`${env.root}/refs/${a.deviceId}.json`]: 1,
    })
    expect(hasRevision(env, ids[0]!)).toBe(false)
    expect(hasRevision(env, ids[1]!)).toBe(false)
  })
})

describe('GC 窗口边界与稳态零修订 GET', () => {
  it('负 historyWindow 按 0 处理：仅保留当前头、清理全部窗口外旧修订（含有效旧孤儿）', async () => {
    const { env, a, ids } = await makeChainEnv(4)
    const orphanDoc: RevisionDoc = {
      format: 1,
      id: 'orphan-neg-window',
      parents: [],
      deviceId: 'dev-orphan',
      generation: 1,
      logicalTime: 1,
      createdAt: 1,
      ...snapshotFromVault(mkVault([mkEntry('o')]), { logicalTime: 1, deviceId: 'dev-orphan' }),
    }
    env.server.seedObject(
      `${env.root}/revisions/orphan-neg-window.rev`,
      await encodeRevisionWithMinimalKdf(orphanDoc, env.password),
    )
    const res = notBusy(await a.sync({ historyWindow: -3 }))
    expect(res.action).toBe('in-sync')
    for (const id of ids.slice(0, 3)) expect(hasRevision(env, id), `${id} 应被清理`).toBe(false)
    expect(hasRevision(env, ids[3]!)).toBe(true)
    expect(env.server.readObject(`${env.root}/revisions/orphan-neg-window.rev`)).toBeNull()
    const mark = env.server.mark()
    expect(notBusy(await a.sync({ historyWindow: -3 })).action).toBe('in-sync')
    expect(deleteCount(env, mark)).toBe(0)
  })

  it('默认窗口 64 下窗口内孤儿保留且不读取；小窗口窗口外孤儿删除；稳态再次同步零修订 GET/DELETE', async () => {
    // 窗口内（headGen=5 ≤ 64）：不可达孤儿直接受窗口保护，不发起修订 GET、不删除
    {
      const { env, a, ids } = await makeChainEnv(5)
      const orphanDoc: RevisionDoc = {
        format: 1,
        id: 'orphan-in-window',
        parents: [],
        deviceId: 'dev-orphan',
        generation: 1,
        logicalTime: 1,
        createdAt: 1,
        ...snapshotFromVault(mkVault([mkEntry('o')]), { logicalTime: 1, deviceId: 'dev-orphan' }),
      }
      const orphanPath = `${env.root}/revisions/orphan-in-window.rev`
      env.server.seedObject(orphanPath, await encodeRevisionWithMinimalKdf(orphanDoc, env.password))
      const mark = env.server.mark()
      expect(notBusy(await a.sync()).action).toBe('in-sync')
      expect(env.server.since(mark).some((e) => e.method === 'GET' && e.path.includes('orphan-in-window'))).toBe(false)
      expect(env.server.readObject(orphanPath)).not.toBeNull()
      for (const id of ids) expect(hasRevision(env, id)).toBe(true)
      // 小历史快路径（maxHeadGeneration ≤ window）：再次同步直接零修订 GET、零 DELETE
      const mark2 = env.server.mark()
      expect(notBusy(await a.sync()).action).toBe('in-sync')
      expect(env.server.since(mark2).some((e) => e.method === 'GET' && e.path.includes('/revisions/'))).toBe(false)
      expect(deleteCount(env, mark2)).toBe(0)
    }
    // 多代历史达到窗口外：孤儿删除，稳态再次同步无修订 GET、无 DELETE
    {
      const { env, a, ids } = await makeChainEnv(5)
      const orphanDoc: RevisionDoc = {
        format: 1,
        id: 'orphan-small-window',
        parents: [],
        deviceId: 'dev-orphan',
        generation: 1,
        logicalTime: 1,
        createdAt: 1,
        ...snapshotFromVault(mkVault([mkEntry('o')]), { logicalTime: 1, deviceId: 'dev-orphan' }),
      }
      const orphanPath = `${env.root}/revisions/orphan-small-window.rev`
      env.server.seedObject(orphanPath, await encodeRevisionWithMinimalKdf(orphanDoc, env.password))
      expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
      expect(env.server.readObject(orphanPath)).toBeNull()
      expect(hasRevision(env, ids[0]!)).toBe(false)
      expect(hasRevision(env, ids[1]!)).toBe(false)
      const mark = env.server.mark()
      expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
      expect(env.server.since(mark).some((e) => e.method === 'GET' && e.path.includes('/revisions/'))).toBe(false)
      expect(deleteCount(env, mark)).toBe(0)
    }
  })
})

describe('GC 可达遍历边界与窗口内保护', () => {
  it('可达父修订缺失（链截断）：忽略缺失父并清理其余窗口外旧修订', async () => {
    const { env, a, ids } = await makeChainEnv(5)
    env.server.deleteObject(`${env.root}/revisions/${ids[3]}.rev`)
    const res = notBusy(await a.sync({ historyWindow: 2 }))
    expect(res.action).toBe('in-sync')
    // r3 缺失截断：r4 可达；r0,r1（gen1,2）窗口外旧代 → 清理；r2（gen3）为 headGen-window 边界，
    // 与可达窗口深度 ≤ historyWindow 的保留代际一致，受在途/边界保护而保留
    for (const id of ids.slice(0, 2)) expect(hasRevision(env, id), `${id} 应被清理`).toBe(false)
    expect(hasRevision(env, ids[2]!)).toBe(true)
    expect(hasRevision(env, ids[4]!)).toBe(true)
  })

  it('可达父修订读取返回 null（瞬态消失）：跳过该支路不崩溃，其余垃圾清理，父 key 不被误删', async () => {
    const { env, a, ids } = await makeChainEnv(5)
    const missingKey = `revisions/${ids[3]}.rev`
    const store: SyncStore = {
      list: (p) => a.store.list(p),
      get: async (key) => (key === missingKey ? null : a.store.get(key)),
      put: (k, d) => a.store.put(k, d),
      delete: (k) => a.store.delete(k),
    }
    const res = notBusy(await a.sync({ store, historyWindow: 2 }))
    expect(res.action).toBe('in-sync')
    // 窗口边界保护（generation ≥ headGen - window）对不可达修订同样生效：r2（gen3）保留；r0,r1 清理
    for (const id of ids.slice(0, 2)) expect(hasRevision(env, id), `${id} 应被清理`).toBe(false)
    for (const id of ids.slice(2)) expect(hasRevision(env, id), `${id} 应保留`).toBe(true)
  })

})

describe('GC 在途未引用新修订保护（ref list 滞后）', () => {
  it('代际保护边界与可达窗口一致：generation == headGen - window 的未引用修订保留，更旧一代删除', async () => {
    const { env, a, ids } = await makeChainEnv(5)
    const snap = snapshotFromVault(mkVault([mkEntry('o')]), { logicalTime: 1, deviceId: 'dev-orphan' })
    const boundaryDoc: RevisionDoc = {
      format: 1, id: 'orphan-boundary', parents: [], deviceId: 'dev-orphan',
      generation: 3, logicalTime: 3, createdAt: 1, ...snap,
    }
    const olderDoc: RevisionDoc = {
      format: 1, id: 'orphan-older', parents: [], deviceId: 'dev-orphan',
      generation: 2, logicalTime: 2, createdAt: 1, ...snap,
    }
    const boundaryPath = `${env.root}/revisions/orphan-boundary.rev`
    const olderPath = `${env.root}/revisions/orphan-older.rev`
    env.server.seedObject(boundaryPath, await encodeRevisionWithMinimalKdf(boundaryDoc, env.password))
    env.server.seedObject(olderPath, await encodeRevisionWithMinimalKdf(olderDoc, env.password))
    // headGen=5, window=2 → 保护阈值 3：gen3（窗口边界）保留并缓存；gen2 删除
    expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
    expect(hasRevision(env, 'orphan-boundary')).toBe(true)
    expect(hasRevision(env, 'orphan-older')).toBe(false)
    expect(hasRevision(env, ids[2]!)).toBe(true)
    // 缓存的边界保护文档后续不再 GET、不删除
    const mark = env.server.mark()
    expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
    expect(env.server.since(mark).some((e) => e.method === 'GET' && e.path.includes('orphan-boundary'))).toBe(false)
    expect(env.server.since(mark).some((e) => e.method === 'DELETE')).toBe(false)
    expect(hasRevision(env, 'orphan-boundary')).toBe(true)
  })

  it('窗口外历史下：无 ref 的在途新 generation 修订保留（后续 ref 可见后纳入），坏孤儿仍删除', async () => {
    const { env, a, ids } = await makeChainEnv(5)
    const headVault = await a.readVault()
    const inflightDoc: RevisionDoc = {
      format: 1,
      id: 'inflight-new',
      parents: [ids[4]!],
      deviceId: 'dev-other',
      generation: 6,
      logicalTime: 6,
      createdAt: 1,
      ...snapshotFromVault(headVault, { logicalTime: 6, deviceId: 'dev-other' }),
    }
    const inflightPath = `${env.root}/revisions/inflight-new.rev`
    env.server.seedObject(inflightPath, await encodeRevisionWithMinimalKdf(inflightDoc, env.password))
    const badPath = `${env.root}/revisions/bad-orphan.rev`
    env.server.seedObject(badPath, new Uint8Array([5, 4, 3, 2]))
    // headGen=5, window=2 → 保护阈值 3；in-flight gen6 > 3 保留；r0/r1 旧代删除；坏孤儿首次只登记不删
    const res = notBusy(await a.sync({ historyWindow: 2 }))
    expect(res.action).toBe('in-sync')
    expect(hasRevision(env, 'inflight-new')).toBe(true)
    expect(hasRevision(env, ids[0]!)).toBe(false)
    expect(hasRevision(env, ids[1]!)).toBe(false)
    expect(env.server.readObject(badPath)).not.toBeNull()
    expect(res.state.gcUndecodableSeen).toEqual(['bad-orphan'])
    // 缓存保护文档：再次同步不再 GET in-flight 修订、不删除；坏孤儿第二次确认仍不可解被删除
    const mark = env.server.mark()
    expect(notBusy(await a.sync({ historyWindow: 2 })).action).toBe('in-sync')
    expect(env.server.since(mark).some((e) => e.method === 'GET' && e.path.includes('inflight-new'))).toBe(false)
    expect(hasRevision(env, 'inflight-new')).toBe(true)
    expect(env.server.readObject(badPath)).toBeNull()
    expect((await a.readState()).gcUndecodableSeen).toEqual([])
    // 延迟 ref 后续可见：对端 ref 出现后 A 快进纳入该在途头，不丢修订
    env.server.seedObject(`${env.root}/refs/dev-other.json`, serializeRef('inflight-new', 1))
    const mark2 = env.server.mark()
    const synced = notBusy(await a.sync({ historyWindow: 2 }))
    expect(synced.action).toBe('downloaded')
    expect(synced.state.localHead).toBe('inflight-new')
    expect(hasRevision(env, 'inflight-new')).toBe(true)
    expect(parseRef(env.server.readObject(`${env.root}/refs/${a.deviceId}.json`)!)!.head).toBe('inflight-new')
    // 新头窗口推进后仅清理更老修订（如 r2），绝不删除在途/当前头修订
    expect(env.server.since(mark2).some((e) => e.method === 'DELETE' && e.path.includes('inflight-new'))).toBe(false)
    expect(hasRevision(env, 'inflight-new')).toBe(true)
  })
})
