// packages/core/test/versionedSync/mergeTwoDevice.test.ts
// Task 7：两端合并语义 C-01..C-13（真实 HTTP Mock WebDAV，双同步顺序对照）。
import { afterEach, describe, expect, it } from 'vitest'
import type { OtpEntry, Tag, Vault } from '../../src/model'
import {
  createSyncEnv,
  convergenceSnapshot,
  converged,
  drain,
  edit,
  sync,
  type SyncEnv,
  type SyncPeer,
} from './helpers/syncFixture'
import { expectNoConditionalHeaders, expectZeroWrite } from './helpers/webdavAssertions'
import { assertAllInvariants, type InvariantOptions } from './helpers/invariants'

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

function mkTag(id: string, name: string): Tag {
  return { id, name }
}

function mkVault(entries: OtpEntry[] = [], tags: Tag[] = [], updatedAt = 1000): Vault {
  return { version: 2, entries, tags, updatedAt }
}

function findEntry(vault: Vault, uuid: string): OtpEntry {
  const found = vault.entries.find((e) => e.uuid === uuid)
  if (!found) throw new Error(`缺少条目 ${uuid}`)
  return found
}

type Order = 'ab' | 'ba'

async function setupBase(base: Vault): Promise<{ env: SyncEnv; a: SyncPeer; b: SyncPeer }> {
  const env = await makeEnv()
  const a = env.addPeer('a')
  await a.writeVault(base)
  await sync(a)
  const b = env.addPeer('b')
  await sync(b)
  return { env, a, b }
}

async function syncInOrder(a: SyncPeer, b: SyncPeer, order: Order): Promise<void> {
  if (order === 'ab') {
    await sync(a)
    await sync(b)
  } else {
    await sync(b)
    await sync(a)
  }
  await drain([a, b])
}

async function canonicalOf(peer: SyncPeer): Promise<{ vault: string; meta: string }> {
  const snap = await convergenceSnapshot(peer)
  return { vault: snap.vault, meta: snap.meta }
}

async function inv(
  env: SyncEnv,
  peers: readonly SyncPeer[],
  opts: Omit<InvariantOptions, 'instances' | 'server'> = {},
): Promise<void> {
  await assertAllInvariants({ instances: peers, server: env.server, ...opts })
}

describe('C-01 两端各自新增不同条目', () => {
  it('两种同步顺序均收敛且规范化结果一致，无冲突无墓碑', { timeout: 30_000 }, async () => {
    const results: Array<{ vault: string; meta: string }> = []
    for (const order of ['ab', 'ba'] as const) {
      const base = mkVault([mkEntry('base', { note: 'b' })])
      const { env, a, b } = await setupBase(base)
      await edit(a, (v) => { v.entries.push(mkEntry('x1', { note: 'from-a' })); v.updatedAt = 2001 })
      await edit(b, (v) => { v.entries.push(mkEntry('x2', { note: 'from-b' })); v.updatedAt = 2002 })
      await syncInOrder(a, b, order)
      expect(await converged([a, b])).toBe(true)
      await inv(env, [a, b])
      const va = await a.readVault()
      expect(va.entries.map((e) => e.uuid).sort()).toEqual(['base', 'x1', 'x2'])
      expect((await a.readState()).workingMeta.conflicts).toEqual([])
      expect((await a.readState()).workingMeta.tombstones).toEqual([])
      expectNoConditionalHeaders(env.server.log)
      results.push(await canonicalOf(a))
    }
    expect(results[0]).toEqual(results[1])
  })
})

describe('C-02 同一条目不同字段细粒度合并', () => {
  it('A 改 note、B 改 tagIds/issuer：两改动都在、无冲突、stamp 各自记录，双序一致', { timeout: 30_000 }, async () => {
    const results: Array<{ vault: string; meta: string }> = []
    for (const order of ['ab', 'ba'] as const) {
      const base = mkVault([mkEntry('x1', { note: 'old', issuer: 'Old', tagIds: [] })], [mkTag('t0', 'Base')])
      const { env, a, b } = await setupBase(base)
      await edit(a, (v) => { findEntry(v, 'x1').note = 'A-note'; v.updatedAt = 2001 })
      await edit(b, (v) => {
        v.tags.push(mkTag('t1', 'New'))
        const x = findEntry(v, 'x1')
        x.tagIds = ['t1']
        x.issuer = 'NewIssuer'
        v.updatedAt = 2002
      })
      await syncInOrder(a, b, order)
      expect(await converged([a, b])).toBe(true)
      await inv(env, [a, b])
      const va = await a.readVault()
      const x = findEntry(va, 'x1')
      expect(x.note).toBe('A-note')
      expect(x.issuer).toBe('NewIssuer')
      expect(x.tagIds).toEqual(['t1'])
      expect(va.tags.map((t) => t.id).sort()).toEqual(['t0', 't1'])
      const state = await a.readState()
      expect(state.workingMeta.conflicts).toEqual([])
      const stamps = state.headDoc!.stamps.entries['x1']!.fields
      expect(stamps.note).toEqual({ logicalTime: 2, deviceId: a.deviceId })
      expect(stamps.issuer).toEqual({ logicalTime: 2, deviceId: b.deviceId })
      expect(state.headDoc!.stamps.tags['t1']).toEqual({
        present: { logicalTime: 2, deviceId: b.deviceId },
        name: { logicalTime: 2, deviceId: b.deviceId },
      })
      results.push(await canonicalOf(a))
    }
    expect(results[0]).toEqual(results[1])
  })
})

describe('C-03 同字段冲突确定性裁决', () => {
  it('logicalTime 更高者胜（即使 deviceId 更小），败者内容保存在 RC 中', { timeout: 30_000 }, async () => {
    const base = mkVault([mkEntry('x1', { label: 'base', note: 'base-note' }), mkEntry('u1', { note: 'u1-base' })])
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(base)
    await sync(a) // R (LT1 dev-a)
    const b = env.addPeer('b')
    await sync(b)

    // A 连续两次无关提交把本端头推到 LT3
    await edit(a, (v) => { findEntry(v, 'u1').note = 'a1'; v.updatedAt = 2001 })
    await sync(a) // A1 LT2
    await edit(a, (v) => { findEntry(v, 'u1').note = 'a2'; v.updatedAt = 2002 })
    await sync(a) // A2 LT3

    // B 相对 R 修改 x1.label（LT2，dev-b）
    await edit(b, (v) => { findEntry(v, 'x1').label = 'from-b'; v.updatedAt = 2003 })
    const rb = await sync(b)
    expect(rb.action).toBe('merged')
    if (rb.action === 'busy') throw new Error('unexpected busy')
    // B 合并 A2 时 x1 只有 B 改动，无冲突
    expect(rb.conflicts).toEqual([])

    // A 相对 A2 修改 x1.label（LT4，dev-a < dev-b 字典序，但 logicalTime 更大）
    await edit(a, (v) => { findEntry(v, 'x1').label = 'from-a'; v.updatedAt = 2004 })
    const ra = await sync(a)
    expect(ra.action).toBe('merged')
    if (ra.action === 'busy') throw new Error('unexpected busy')
    expect(ra.conflicts).toHaveLength(1)
    const rc = ra.conflicts[0]!
    expect(rc.kind).toBe('entry')
    expect(rc.targetId).toBe('x1')
    expect(rc.field).toBe('label')
    expect(rc.base).toBe('base')
    expect(rc.sides[0]).toEqual({ value: 'from-b', stamp: { logicalTime: 2, deviceId: b.deviceId } })
    expect(rc.sides[1]).toEqual({ value: 'from-a', stamp: { logicalTime: 4, deviceId: a.deviceId } })
    expect(rc.winner).toBe(1)
    expect(rc.resolved).toBe(false)
    expect(findEntry(await a.readVault(), 'x1').label).toBe('from-a')

    await sync(b)
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    await inv(env, [a, b])
    const vb = await b.readVault()
    expect(findEntry(vb, 'x1').label).toBe('from-a')
    expect(findEntry(vb, 'u1').note).toBe('a2')
    expect((await b.readState()).workingMeta.conflicts).toEqual([rc])
    // 重复同步不再新增 RC
    const before = (await b.readState()).workingMeta.conflicts.length
    await drain([a, b])
    expect((await a.readState()).workingMeta.conflicts).toHaveLength(before)
    expect((await b.readState()).workingMeta.conflicts).toHaveLength(before)
  })

  it('同 logicalTime 按 deviceId 全序裁决；两种同步顺序得到同一胜者与同一冲突 id', async () => {
    const rcByOrder: unknown[] = []
    for (const order of ['ab', 'ba'] as const) {
      const base = mkVault([mkEntry('x1', { label: 'base' })])
      const { a, b } = await setupBase(base)
      await edit(a, (v) => { findEntry(v, 'x1').label = 'from-a'; v.updatedAt = 2001 })
      await edit(b, (v) => { findEntry(v, 'x1').label = 'from-b'; v.updatedAt = 100 }) // 墙钟更早不参与裁决
      await syncInOrder(a, b, order)
      expect(await converged([a, b])).toBe(true)
      const state = await a.readState()
      expect(findEntry(await a.readVault(), 'x1').label).toBe('from-b') // dev-b > dev-a
      expect(state.workingMeta.conflicts).toHaveLength(1)
      const rc = state.workingMeta.conflicts[0]!
      expect(rc.sides).toEqual([
        { value: 'from-a', stamp: { logicalTime: 2, deviceId: a.deviceId } },
        { value: 'from-b', stamp: { logicalTime: 2, deviceId: b.deviceId } },
      ])
      expect(rc.winner).toBe(1)
      rcByOrder.push(rc)
    }
    expect(rcByOrder[0]).toEqual(rcByOrder[1])
  })
})

describe('C-04 删改对撞保留修改并记录冲突', () => {
  it('A 修改 X、B 删除 X：X 保留 A 修改 + present 冲突，后续同步稳定', { timeout: 30_000 }, async () => {
    const results: Array<{ vault: string; meta: string }> = []
    for (const order of ['ab', 'ba'] as const) {
      const base = mkVault([mkEntry('x1', { note: 'base' })])
      const { env, a, b } = await setupBase(base)
      await edit(a, (v) => { findEntry(v, 'x1').note = 'modified'; v.updatedAt = 2001 })
      await edit(b, (v) => { v.entries = []; v.updatedAt = 2002 })
      await syncInOrder(a, b, order)
      expect(await converged([a, b])).toBe(true)
      await inv(env, [a, b])
      for (let i = 0; i < 2; i++) {
        await sync(a)
        await sync(b)
      }
      const va = await a.readVault()
      expect(va.entries.map((e) => e.uuid)).toEqual(['x1'])
      expect(findEntry(va, 'x1').note).toBe('modified')
      const conflicts = (await a.readState()).workingMeta.conflicts
      expect(conflicts).toHaveLength(1)
      const rc = conflicts[0]!
      expect(rc.kind).toBe('entry')
      expect(rc.targetId).toBe('x1')
      expect(rc.field).toBe('present')
      expect(rc.base).toEqual(expect.objectContaining({ uuid: 'x1', note: 'base' }))
      const winnerSide = rc.sides[rc.winner]!
      const loserSide = rc.sides[1 - rc.winner]!
      expect(winnerSide.value).toEqual(expect.objectContaining({ uuid: 'x1', note: 'modified' }))
      expect(loserSide.value).toBeNull()
      expect(rc.winner).toBe(0) // sides 按 stamp 升序：present(LT1) < tombstone(LT2)
      results.push(await canonicalOf(a))
    }
    expect(results[0]).toEqual(results[1])
  })
})

describe('C-05 删除传播与离线新增', () => {
  it('A 删除 X → B 收到删除；B 再离线新增 Y 并同步，删除仍生效且 Y 保留', { timeout: 30_000 }, async () => {
    const base = mkVault([mkEntry('x1'), mkEntry('z1', { order: 1 })])
    const { env, a, b } = await setupBase(base)
    await edit(a, (v) => { v.entries = v.entries.filter((e) => e.uuid !== 'x1'); v.updatedAt = 2001 })
    await sync(a)
    const rb = await sync(b) // B 快进收到删除
    expect(rb.action).toBe('downloaded')
    if (rb.action === 'busy') throw new Error('unexpected busy')
    expect(rb.applied).toBe(true)
    expect((await b.readVault()).entries.map((e) => e.uuid)).toEqual(['z1'])

    await edit(b, (v) => { v.entries.push(mkEntry('y1', { order: 2, note: 'offline-add' })); v.updatedAt = 2002 })
    const rb2 = await sync(b)
    expect(rb2.action).toBe('uploaded')
    expect((await b.readState()).headDoc!.tombstones).toEqual([
      { kind: 'entry', id: 'x1', stamp: { logicalTime: 2, deviceId: a.deviceId } },
    ])
    await sync(a)
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    await inv(env, [a, b])
    for (const p of [a, b]) {
      const v = await p.readVault()
      expect(v.entries.map((e) => e.uuid).sort()).toEqual(['y1', 'z1'])
      const meta = (await p.readState()).workingMeta
      expect(meta.tombstones).toEqual([
        { kind: 'entry', id: 'x1', stamp: { logicalTime: 2, deviceId: a.deviceId } },
      ])
      expect(meta.conflicts).toEqual([])
    }
    const mark = env.server.mark()
    await sync(a)
    await sync(b)
    expectZeroWrite(env.server, mark)
  })
})

describe('C-06 标签合并与冲突', () => {
  it('增删改名标签 + 双方改不同条目：删除传播、T1 改名冲突按 stamp、两端一致', async () => {
    const results: Array<{ vault: string; meta: string }> = []
    for (const order of ['ab', 'ba'] as const) {
      const base = mkVault(
        [
          mkEntry('x1', { tagIds: ['t1', 't2'] }),
          mkEntry('y1', { order: 1 }),
        ],
        [mkTag('t1', 'One'), mkTag('t2', 'Two')],
      )
      const { a, b } = await setupBase(base)
      await edit(a, (v) => {
        v.tags = v.tags.filter((t) => t.id !== 't2')
        v.tags.push(mkTag('t3', 'Three'))
        v.tags.find((t) => t.id === 't1')!.name = 'One-A'
        findEntry(v, 'x1').note = 'A-note'
        v.updatedAt = 2001
      })
      await edit(b, (v) => {
        v.tags.push(mkTag('t4', 'Four'))
        v.tags.find((t) => t.id === 't1')!.name = 'One-B'
        findEntry(v, 'y1').note = 'B-note'
        v.updatedAt = 2002
      })
      await syncInOrder(a, b, order)
      expect(await converged([a, b])).toBe(true)
      const va = await a.readVault()
      expect(va.tags.map((t) => t.id).sort()).toEqual(['t1', 't3', 't4'])
      expect(va.tags.find((t) => t.id === 't1')!.name).toBe('One-B') // dev-b > dev-a
      expect(va.tags.find((t) => t.id === 't3')!.name).toBe('Three')
      expect(va.tags.find((t) => t.id === 't4')!.name).toBe('Four')
      expect(findEntry(va, 'x1').note).toBe('A-note')
      expect(findEntry(va, 'y1').note).toBe('B-note')
      const meta = (await a.readState()).workingMeta
      expect(meta.tombstones).toEqual([
        { kind: 'tag', id: 't2', stamp: { logicalTime: 2, deviceId: a.deviceId } },
      ])
      expect(meta.conflicts).toHaveLength(1)
      const rc = meta.conflicts[0]!
      expect(rc).toMatchObject({ kind: 'tag', targetId: 't1', field: 'name', base: 'One', winner: 1 })
      expect(rc.sides).toEqual([
        { value: 'One-A', stamp: { logicalTime: 2, deviceId: a.deviceId } },
        { value: 'One-B', stamp: { logicalTime: 2, deviceId: b.deviceId } },
      ])
      results.push(await canonicalOf(a))
    }
    expect(results[0]).toEqual(results[1])
  })
})

describe('C-07 系统字段合并（不产生冲突）', () => {
  it('note/secret 自动合并；order/updatedAt/vault.updatedAt 确定性收敛且无 RC', { timeout: 30_000 }, async () => {
    const results: Array<{ vault: string; meta: string }> = []
    for (const order of ['ab', 'ba'] as const) {
      const base = mkVault([
        mkEntry('x1', { note: 'old-note', secret: 'SECRET1', order: 5, updatedAt: 100 }),
        mkEntry('z1', { label: 'orig', order: 6 }),
      ])
      const { env, a, b } = await setupBase(base)
      await edit(a, (v) => {
        const x = findEntry(v, 'x1')
        x.note = 'A-note'
        x.order = 1
        x.updatedAt = 2001
        v.updatedAt = 5001
      })
      await edit(b, (v) => {
        const x = findEntry(v, 'x1')
        x.secret = 'SECRET2'
        x.updatedAt = 2002
        findEntry(v, 'z1').label = 'B-Z'
        v.updatedAt = 5002
      })
      await syncInOrder(a, b, order)
      expect(await converged([a, b])).toBe(true)
      await inv(env, [a, b])
      const va = await a.readVault()
      const x = findEntry(va, 'x1')
      expect(x.note).toBe('A-note')
      expect(x.secret).toBe('SECRET2')
      expect(x.order).toBe(1)
      expect(x.updatedAt).toBe(2002)
      expect(findEntry(va, 'z1').label).toBe('B-Z')
      expect(va.updatedAt).toBe(5002)
      const meta = (await a.readState()).workingMeta
      expect(meta.conflicts).toEqual([])
      results.push(await canonicalOf(a))
    }
    expect(results[0]).toEqual(results[1])
  })
})

describe('C-08 双方改成相同值（无冲突）', () => {
  it('X.period 同时改为 60：值取 60、无 RC、stamp 确定且重复同步稳定', async () => {
    const results: Array<{ vault: string; meta: string }> = []
    for (const order of ['ab', 'ba'] as const) {
      const base = mkVault([mkEntry('x1', { period: 30 })])
      const { a, b } = await setupBase(base)
      await edit(a, (v) => { findEntry(v, 'x1').period = 60; v.updatedAt = 2001 })
      await edit(b, (v) => { findEntry(v, 'x1').period = 60; v.updatedAt = 2002 })
      await syncInOrder(a, b, order)
      expect(await converged([a, b])).toBe(true)
      expect(findEntry(await a.readVault(), 'x1').period).toBe(60)
      const state = await a.readState()
      expect(state.workingMeta.conflicts).toEqual([])
      expect(state.headDoc!.stamps.entries['x1']!.fields.period).toEqual({
        logicalTime: 2,
        deviceId: b.deviceId,
      })
      await drain([a, b])
      expect(findEntry(await a.readVault(), 'x1').period).toBe(60)
      results.push(await canonicalOf(a))
    }
    expect(results[0]).toEqual(results[1])
  })
})

describe('C-09 tagIds 集合三方合并', () => {
  it('A 加 t1、B 删 t0：保留新增 t1、删除 t0、无 RC（Task 2 Ruling）', async () => {
    const results: Array<{ vault: string; meta: string }> = []
    for (const order of ['ab', 'ba'] as const) {
      const base = mkVault([mkEntry('x1', { tagIds: ['t0'] })], [mkTag('t0', 'Zero')])
      const { a, b } = await setupBase(base)
      await edit(a, (v) => { findEntry(v, 'x1').tagIds = ['t0', 't1']; v.updatedAt = 2001 })
      await edit(b, (v) => { findEntry(v, 'x1').tagIds = []; v.updatedAt = 2002 })
      await syncInOrder(a, b, order)
      expect(await converged([a, b])).toBe(true)
      expect(findEntry(await a.readVault(), 'x1').tagIds).toEqual(['t1'])
      expect((await a.readState()).workingMeta.conflicts).toEqual([])
      results.push(await canonicalOf(a))
    }
    expect(results[0]).toEqual(results[1])
  })

  it('A 加 t1、B 加 t2：并集且无 RC', async () => {
    const base = mkVault([mkEntry('x1', { tagIds: ['t0'] })])
    const { a, b } = await setupBase(base)
    await edit(a, (v) => { findEntry(v, 'x1').tagIds = ['t0', 't1']; v.updatedAt = 2001 })
    await edit(b, (v) => { findEntry(v, 'x1').tagIds = ['t0', 't2']; v.updatedAt = 2002 })
    await syncInOrder(a, b, 'ab')
    expect(await converged([a, b])).toBe(true)
    expect(findEntry(await a.readVault(), 'x1').tagIds).toEqual(['t0', 't1', 't2'])
    expect((await a.readState()).workingMeta.conflicts).toEqual([])
  })
})

describe('C-10 数组字段原子冲突与无 base 同 id 新条目', () => {
  it('matchRules 整体原子：不同规则产生 RC、胜者整组取用、败者保存在 RC', async () => {
    const results: Array<{ vault: string; meta: string }> = []
    for (const order of ['ab', 'ba'] as const) {
      const base = mkVault([mkEntry('x1', { matchRules: [{ strategy: 'host', pattern: 'a.example' }] })])
      const { a, b } = await setupBase(base)
      const rulesA = [{ strategy: 'host' as const, pattern: 'a2.example' }]
      const rulesB = [{ strategy: 'host' as const, pattern: 'b2.example' }]
      await edit(a, (v) => { findEntry(v, 'x1').matchRules = rulesA; v.updatedAt = 2001 })
      await edit(b, (v) => { findEntry(v, 'x1').matchRules = rulesB; v.updatedAt = 2002 })
      await syncInOrder(a, b, order)
      expect(await converged([a, b])).toBe(true)
      expect(findEntry(await a.readVault(), 'x1').matchRules).toEqual(rulesB) // dev-b 胜
      const meta = (await a.readState()).workingMeta
      expect(meta.conflicts).toHaveLength(1)
      const rc = meta.conflicts[0]!
      expect(rc).toMatchObject({
        kind: 'entry',
        targetId: 'x1',
        field: 'matchRules',
        base: [{ strategy: 'host', pattern: 'a.example' }],
        winner: 1,
      })
      expect(rc.sides.map((s) => s.value)).toEqual([rulesA, rulesB])
      results.push(await canonicalOf(a))
    }
    expect(results[0]).toEqual(results[1])
  })

  it('双方各自新增同 uuid 条目但内容不同：逐字段按 stamp 裁决并记录 RC', async () => {
    const results: Array<{ vault: string; meta: string }> = []
    for (const order of ['ab', 'ba'] as const) {
      const base = mkVault([mkEntry('z0')])
      const { a, b } = await setupBase(base)
      await edit(a, (v) => {
        v.entries.push(mkEntry('dup', { label: 'A-label', secret: 'A-secret', note: 'A-note' }))
        v.updatedAt = 2001
      })
      await edit(b, (v) => {
        v.entries.push(mkEntry('dup', { label: 'B-label', secret: 'B-secret', note: 'same-note' }))
        v.updatedAt = 2002
      })
      // 让 A/B 的 note 相同：重新写入 A 的 note 使两边一致（两边本地编辑后相同值）
      await edit(a, (v) => { findEntry(v, 'dup').note = 'same-note' })
      await syncInOrder(a, b, order)
      expect(await converged([a, b])).toBe(true)
      const va = await a.readVault()
      const dup = findEntry(va, 'dup')
      expect(dup.label).toBe('B-label')
      expect(dup.secret).toBe('B-secret')
      expect(dup.note).toBe('same-note')
      const meta = (await a.readState()).workingMeta
      const fields = meta.conflicts.map((c) => c.field).sort()
      expect(fields).toEqual(['label', 'secret']) // note 双方同为 same-note 不冲突
      for (const rc of meta.conflicts) {
        expect(rc.targetId).toBe('dup')
        expect(rc.sides).toHaveLength(2)
        expect(rc.winner).toBe(1)
        expect(rc.resolved).toBe(false)
      }
      results.push(await canonicalOf(a))
    }
    expect(results[0]).toEqual(results[1])
  })
})

describe('C-11 双方都删与重建同 id', () => {
  it('双删墓碑保留一致；重建同 id 标签移除墓碑并保留新内容，旧内容不复活', async () => {
    const results: Array<{ vault: string; meta: string }> = []
    for (const order of ['ab', 'ba'] as const) {
      const base = mkVault([mkEntry('x1'), mkEntry('k1', { order: 1 })], [mkTag('t1', 'OldName')])
      const { a, b } = await setupBase(base)
      const del = (v: Vault): void => {
        v.entries = v.entries.filter((e) => e.uuid !== 'x1')
        v.tags = []
        v.updatedAt = 2001
      }
      await edit(a, del)
      await edit(b, del)
      await syncInOrder(a, b, order)
      expect(await converged([a, b])).toBe(true)
      const meta = (await a.readState()).workingMeta
      expect(meta.tombstones).toEqual([
        { kind: 'entry', id: 'x1', stamp: { logicalTime: 2, deviceId: b.deviceId } },
        { kind: 'tag', id: 't1', stamp: { logicalTime: 2, deviceId: b.deviceId } },
      ])
      expect((await a.readVault()).entries.map((e) => e.uuid)).toEqual(['k1'])
      expect((await a.readVault()).tags).toEqual([])
      results.push(await canonicalOf(a))

      // A 重建同 id 标签 T 新内容
      await edit(a, (v) => {
        v.tags.push(mkTag('t1', 'Reborn'))
        v.updatedAt = 3001
      })
      await sync(a)
      await sync(b)
      await drain([a, b])
      expect(await converged([a, b])).toBe(true)
      const va = await a.readVault()
      expect(va.tags).toEqual([mkTag('t1', 'Reborn')])
      expect(va.entries.some((e) => e.uuid === 'x1')).toBe(false)
      const meta2 = (await a.readState()).workingMeta
      expect(meta2.tombstones).toEqual([
        { kind: 'entry', id: 'x1', stamp: { logicalTime: 2, deviceId: b.deviceId } },
      ])
    }
    expect(results[0]).toEqual(results[1])
  })
})

describe('C-12 同 order 重排与增删并发', () => {
  it('重排 order、删除/新增条目、同条目不同字段合并：排序确定、无 RC、双序一致', async () => {
    const results: Array<{ vault: string; meta: string }> = []
    for (const order of ['ab', 'ba'] as const) {
      const base = mkVault([
        mkEntry('e1', { order: 0 }),
        mkEntry('e2', { order: 0, updatedAt: 100 }),
        mkEntry('e3', { order: 0 }),
      ])
      const { a, b } = await setupBase(base)
      await edit(a, (v) => {
        const e1 = findEntry(v, 'e1')
        e1.note = 'A-note'
        e1.order = 2
        e1.updatedAt = 2001
        findEntry(v, 'e3').order = 1
        v.updatedAt = 2001
      })
      await edit(b, (v) => {
        v.entries = v.entries.filter((e) => e.uuid !== 'e2')
        v.entries.push(mkEntry('e4', { order: 0, note: 'new4' }))
        const e1 = findEntry(v, 'e1')
        e1.issuer = 'B-issuer'
        e1.updatedAt = 2002
        v.updatedAt = 2002
      })
      await syncInOrder(a, b, order)
      expect(await converged([a, b])).toBe(true)
      const va = await a.readVault()
      expect(va.entries.map((e) => e.uuid)).toEqual(['e4', 'e3', 'e1'])
      const e1 = findEntry(va, 'e1')
      expect(e1.note).toBe('A-note')
      expect(e1.issuer).toBe('B-issuer')
      expect(e1.order).toBe(2)
      expect(findEntry(va, 'e3').order).toBe(1)
      const meta = (await a.readState()).workingMeta
      expect(meta.conflicts).toEqual([])
      expect(meta.tombstones).toEqual([
        { kind: 'entry', id: 'e2', stamp: { logicalTime: 2, deviceId: b.deviceId } },
      ])
      results.push(await canonicalOf(a))
    }
    expect(results[0]).toEqual(results[1])
  })
})

describe('C-13 20 条目批量修改：快照完整、请求数与条目数无关', () => {
  it('各改 10 条、各新增/删除：全部改动收敛无 RC，请求数有界', { timeout: 30_000 }, async () => {
    const entries: OtpEntry[] = []
    for (let i = 0; i < 22; i++) entries.push(mkEntry(`e${String(i).padStart(2, '0')}`, { order: i }))
    const base = mkVault(entries)
    const { env, a, b } = await setupBase(base)
    await edit(a, (v) => {
      for (let i = 0; i < 10; i++) findEntry(v, `e${String(i).padStart(2, '0')}`).note = `A-${i}`
      v.entries.push(mkEntry('a1', { order: 100 }), mkEntry('a2', { order: 101 }))
      v.entries = v.entries.filter((e) => e.uuid !== 'e20')
      v.updatedAt = 2001
    })
    await edit(b, (v) => {
      for (let i = 10; i < 20; i++) findEntry(v, `e${String(i).padStart(2, '0')}`).note = `B-${i}`
      v.entries.push(mkEntry('b1', { order: 102 }), mkEntry('b2', { order: 103 }))
      v.entries = v.entries.filter((e) => e.uuid !== 'e21')
      v.updatedAt = 2002
    })
    const mark = env.server.mark()
    await sync(a)
    await sync(b)
    const requests = env.server.since(mark)
    // 不按条目逐条请求：总请求数有界且远小于条目数 × 多轮（仅修订/ref/少量 GET）
    expect(requests.length).toBeLessThan(50)
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    await inv(env, [a, b])
    const va = await a.readVault()
    expect(va.entries).toHaveLength(24)
    for (let i = 0; i < 10; i++) expect(findEntry(va, `e${String(i).padStart(2, '0')}`).note).toBe(`A-${i}`)
    for (let i = 10; i < 20; i++) expect(findEntry(va, `e${String(i).padStart(2, '0')}`).note).toBe(`B-${i}`)
    expect(va.entries.some((e) => e.uuid === 'e20' || e.uuid === 'e21')).toBe(false)
    for (const id of ['a1', 'a2', 'b1', 'b2']) expect(va.entries.some((e) => e.uuid === id)).toBe(true)
    const meta = (await a.readState()).workingMeta
    expect(meta.conflicts).toEqual([])
    expect(meta.tombstones.map((t) => t.id).sort()).toEqual(['e20', 'e21'])
  })
})
