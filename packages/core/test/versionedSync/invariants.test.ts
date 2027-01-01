// packages/core/test/versionedSync/invariants.test.ts
// Task 16：全局不变量检查器自身回归（正向通过 + 逐项负向篡改必须被 INV 编号捕获，防止空转断言）。
import { afterEach, describe, expect, it } from 'vitest'
import type { OtpEntry, Vault } from '../../src/model'
import type { Seal } from '../../src/cloud/syncState'
import { VAULT_KEY } from '../../src/storage/vaultStore'
import { serializeRef } from '../../src/sync/versioned/revisionDoc'
import type { VersionedSyncState } from '../../src/sync/versioned/types'
import {
  createSyncEnv,
  drain,
  edit,
  sync,
  type SyncEnv,
  type SyncPeer,
} from './helpers/syncFixture'
import {
  assertAllInvariants,
  captureRefsBaseline,
  type IntentLedgerOp,
} from './helpers/invariants'

const envs: SyncEnv[] = []

afterEach(async () => {
  for (const env of envs.splice(0)) await env.close()
})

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

function mkVault(entries: OtpEntry[] = []): Vault {
  return { version: 2, entries, tags: [], updatedAt: 1000 }
}

function findEntry(vault: Vault, uuid: string): OtpEntry {
  const found = vault.entries.find((e) => e.uuid === uuid)
  if (!found) throw new Error(`缺少条目 ${uuid}`)
  return found
}

const reverseSeal: Seal = {
  async seal(plain: string): Promise<string> {
    return `sealed:${[...plain].reverse().join('')}`
  },
  async unseal(sealed: string): Promise<string> {
    if (!sealed.startsWith('sealed:')) throw new Error('bad seal')
    return [...sealed.slice('sealed:'.length)].reverse().join('')
  },
}

async function setupConverged(opts: { conflict?: boolean; seal?: boolean } = {}): Promise<{
  env: SyncEnv
  a: SyncPeer
  b: SyncPeer
  baseline: Record<string, string | null>
}> {
  const env = await makeEnv()
  const stateSeal = opts.seal === true ? reverseSeal : undefined
  const a = env.addPeer('a', { stateSeal })
  const b = env.addPeer('b', { stateSeal })
  await a.writeVault(mkVault([mkEntry('x1', { note: 'SENT-INV-BASE' })]))
  await sync(a)
  await sync(b)
  const baseline = await captureRefsBaseline([a, b], env.server)
  if (opts.conflict === true) {
    await edit(a, (v) => { findEntry(v, 'x1').note = 'SENT-INV-A2'; v.updatedAt = 2001 })
    await edit(b, (v) => { findEntry(v, 'x1').note = 'SENT-INV-B2'; v.updatedAt = 2002 })
    await sync(a)
    await sync(b)
    await drain([a, b])
  }
  return { env, a, b, baseline }
}

const CONFLICT_SENTINELS = ['SENT-INV-BASE', 'SENT-INV-A2', 'SENT-INV-B2']
const CONFLICT_LEDGER: IntentLedgerOp[] = [
  { opId: 'a1', seq: 0, peer: 'a', kind: 'entry-fields', targetKind: 'entry', targetId: 'x1', fields: { note: 'SENT-INV-A2' } },
  { opId: 'b1', seq: 1, peer: 'b', kind: 'entry-fields', targetKind: 'entry', targetId: 'x1', fields: { note: 'SENT-INV-B2' } },
]

async function cloneState(peer: SyncPeer): Promise<VersionedSyncState> {
  return JSON.parse(JSON.stringify(await peer.readState())) as VersionedSyncState
}

describe('assertAllInvariants：正向通过', () => {
  it('冲突收敛态 + 哨兵/账本/refsBefore/修订 UUID/稳态零写/租约/合并代数全部通过', { timeout: 60_000 }, async () => {
    const { env, a, b, baseline } = await setupConverged({ conflict: true })
    await expect(
      assertAllInvariants({
        instances: [a, b],
        server: env.server,
        ledger: CONFLICT_LEDGER,
        refsBefore: baseline,
        sentinels: CONFLICT_SENTINELS,
        requireUuidRevisionIds: true,
        verifyZeroWrite: true,
      }),
    ).resolves.toBeUndefined()
  })

  it('密封本地状态（stateSeal）满足 requireSealedLocalState', { timeout: 60_000 }, async () => {
    const { env, a, b } = await setupConverged({ seal: true })
    await expect(
      assertAllInvariants({
        instances: [a, b],
        server: env.server,
        sentinels: ['SENT-INV-BASE'],
        requireSealedLocalState: true,
      }),
    ).resolves.toBeUndefined()
  })
})

describe('assertAllInvariants：负向篡改被对应 INV 捕获（非空转）', () => {
  it('INV-6：云端明文哨兵（含 base64 形式）与 ref 额外字段/明文本地状态均被拒绝', { timeout: 60_000 }, async () => {
    const { env, a, b } = await setupConverged()
    const leakPath = `${env.root}/revisions/leak.rev`
    const b64 = Buffer.from('SENT-LEAK', 'utf8').toString('base64')
    env.server.seedObject(
      leakPath,
      JSON.stringify({ v: 2, kdf: { alg: 'argon2id', salt: 'x' }, aead: 'aes-256-gcm', ciphertext: b64 }),
    )
    await expect(
      assertAllInvariants({ instances: [a, b], server: env.server, sentinels: ['SENT-LEAK'] }),
    ).rejects.toThrow(/INV-6/)
    env.server.deleteObject(leakPath)

    const refPath = `${env.root}/refs/dev-x.json`
    env.server.seedObject(refPath, JSON.stringify({ format: 1, head: 'abc', updatedAt: 1, extra: 1 }))
    await expect(assertAllInvariants({ instances: [a, b], server: env.server })).rejects.toThrow(/INV-6/)
    env.server.deleteObject(refPath)

    // 未密封的明文本地状态在 requireSealedLocalState 下必须失败
    await expect(
      assertAllInvariants({ instances: [a, b], server: env.server, sentinels: ['SENT-INV-BASE'], requireSealedLocalState: true }),
    ).rejects.toThrow(/INV-6/)
  })

  it('INV-5/INV-7：ref 指向缺失修订、refsBefore 回退、修订不可变违例、ref 越权写入均被拒绝', { timeout: 60_000 }, async () => {
    const { env, a, b } = await setupConverged()
    const ghostRef = `${env.root}/refs/dev-ghost.json`
    env.server.seedObject(ghostRef, serializeRef('missing-head', 1))
    await expect(assertAllInvariants({ instances: [a, b], server: env.server })).rejects.toThrow(/INV-7 ref→missing/)
    env.server.deleteObject(ghostRef)

    await expect(
      assertAllInvariants({ instances: [a, b], server: env.server, refsBefore: { 'dev-a': 'old-unknown-head' } }),
    ).rejects.toThrow(/INV-5 ref 回退/)
    await expect(
      assertAllInvariants({ instances: [a, b], server: env.server, refsBefore: { 'dev-a': null } }),
    ).resolves.toBeUndefined()

    // 伪造：同修订 key 不同字节 PUT（INV-5 修订不可变）
    const revPut = env.server.log.find((e) => e.method === 'PUT' && e.path.includes('/revisions/'))!
    env.server.log.push({ ...revPut, seq: 999_999, requestSha256: 'different-bytes' })
    await expect(assertAllInvariants({ instances: [a, b], server: env.server })).rejects.toThrow(/PUT 次数|不同字节 PUT/)
    env.server.log.pop()

    // 伪造：非属主客户端写 ref（INV-5 ref 归属）
    env.server.log.push({
      ...revPut,
      seq: 999_998,
      method: 'PUT',
      path: `${env.root}/refs/${a.deviceId}.json`,
      client: 'b',
    })
    await expect(assertAllInvariants({ instances: [a, b], server: env.server })).rejects.toThrow(/INV-5 refs\//)
    env.server.log.pop()
  })

  it('INV-8/INV-2：篡改冲突 id 与墓碑复活（墓碑+实体并存）被拒绝', { timeout: 60_000 }, async () => {
    const { env, a, b } = await setupConverged({ conflict: true })
    const original = await cloneState(a)
    try {
      const badConflict = await cloneState(a)
      badConflict.workingMeta.conflicts[0]!.id = 'f'.repeat(64)
      await a.writeState(badConflict)
      await expect(
        assertAllInvariants({
          instances: [a, b],
          server: env.server,
          expectConverged: false,
          checkMergeAlgebra: false,
        }),
      ).rejects.toThrow(/INV-8/)
    } finally {
      await a.writeState(original)
    }
    const tombstoned = await cloneState(a)
    tombstoned.workingMeta.tombstones.push({ kind: 'entry', id: 'x1', stamp: { logicalTime: 9, deviceId: 'dev-a' } })
    await a.writeState(tombstoned)
    await expect(
      assertAllInvariants({
        instances: [a, b],
        server: env.server,
        expectConverged: false,
        checkMergeAlgebra: false,
      }),
    ).rejects.toThrow(/INV-2 墓碑/)
    await a.writeState(original)
  })

  it('INV-1：账本中丢失的编辑值被拒绝（未在 vault 也未在冲突记录）', { timeout: 60_000 }, async () => {
    const { env, a, b } = await setupConverged({ conflict: true })
    const ledger: IntentLedgerOp[] = [
      ...CONFLICT_LEDGER,
      { opId: 'lost', seq: 2, peer: 'a', kind: 'entry-fields', targetKind: 'entry', targetId: 'x1', fields: { note: 'SENT-LOST-VALUE' } },
    ]
    await expect(
      assertAllInvariants({ instances: [a, b], server: env.server, ledger }),
    ).rejects.toThrow(/INV-1 丢失改动/)
  })

  it('INV-4：稳态再同步出现写请求时零写校验失败', { timeout: 60_000 }, async () => {
    const { env, a, b } = await setupConverged()
    await edit(a, (v) => { findEntry(v, 'x1').note = 'SENT-DIRTY'; v.updatedAt = 3000 })
    await expect(
      assertAllInvariants({
        instances: [a, b],
        server: env.server,
        expectConverged: false,
        checkMergeAlgebra: false,
        verifyZeroWrite: true,
      }),
    ).rejects.toThrow(/INV-4/)
  })

  it('INV-11：租约泄漏与被拒上下文产生云请求均被拒绝', { timeout: 60_000 }, async () => {
    const { env, a, b } = await setupConverged()
    const handle = await a.lease.acquire(a.sourceId)
    expect(handle).not.toBeNull()
    await expect(
      assertAllInvariants({ instances: [a, b], server: env.server, checkMergeAlgebra: false }),
    ).rejects.toThrow(/INV-11 租约/)
    await handle!.release()

    await expect(
      assertAllInvariants({
        instances: [a, b],
        server: env.server,
        checkMergeAlgebra: false,
        rejectedClients: ['a'],
      }),
    ).rejects.toThrow(/INV-11 被拒上下文/)
  })

  it('INV-12：命名空间外对象、旧单对象被改写、禁止路径前缀均被拒绝', { timeout: 60_000 }, async () => {
    const { env, a, b } = await setupConverged()
    const stray = `${env.root}/stray.txt`
    env.server.seedObject(stray, 'x')
    await expect(assertAllInvariants({ instances: [a, b], server: env.server })).rejects.toThrow(/INV-12/)
    env.server.deleteObject(stray)

    env.server.seedObject('legacy.bak', 'new-bytes')
    await expect(
      assertAllInvariants({
        instances: [a, b],
        server: env.server,
        routing: {
          legacyObjectPath: 'legacy.bak',
          legacyObjectBytes: new TextEncoder().encode('old-bytes'),
        },
      }),
    ).rejects.toThrow(/INV-12 旧单对象字节被改写/)
    env.server.deleteObject('legacy.bak')

    await expect(
      assertAllInvariants({
        instances: [a, b],
        server: env.server,
        routing: { forbiddenPathPrefixes: [env.root] },
      }),
    ).rejects.toThrow(/INV-12/)
  })

  it('INV-3：未收敛实例（仅一方本地已改）被检出', { timeout: 60_000 }, async () => {
    const { env, a, b } = await setupConverged()
    await edit(a, (v) => { findEntry(v, 'x1').note = 'SENT-DIVERGED'; v.updatedAt = 4000 })
    await expect(
      assertAllInvariants({ instances: [a, b], server: env.server, checkMergeAlgebra: false }),
    ).rejects.toThrow(/INV-3/)
    // 确认存储层未损坏（读回原始 vault 正常）
    const raw = await a.storage.get(VAULT_KEY)
    expect(raw).toContain('SENT-DIVERGED')
  })
})
