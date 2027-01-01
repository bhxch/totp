// packages/core/test/versionedSync/conflictLifecycle.test.ts
// Task 16：冲突记录生命周期 I-01..I-07（字段级冲突身份/解决传播/确认解决/并发新编辑/并发解决/单调合并/上限裁剪）。
import { afterEach, describe, expect, it } from 'vitest'
import type { OtpEntry, Tag, Vault } from '../../src/model'
import { canonicalJson } from '../../src/cloud/canonical'
import { resolveConflict } from '../../src/sync/versioned/conflictResolution'
import { encodeRevisionDoc } from '../../src/sync/versioned/revisionDoc'
import { canonicalMeta, makeConflictIdSync, snapshotFromVault, stripVaultRev } from '../../src/sync/versioned/stamps'
import type { ConflictRecord, RevisionDoc } from '../../src/sync/versioned/types'
import {
  convergenceSnapshot,
  createSyncEnv,
  converged,
  drain,
  edit,
  sync,
  type SyncEnv,
  type SyncPeer,
} from './helpers/syncFixture'
import { assertAllInvariants } from './helpers/invariants'
import { expectZeroWrite } from './helpers/webdavAssertions'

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

function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

async function setupConflict(opts: { noteA?: string; noteB?: string; syncOrder?: 'ab' | 'ba' } = {}): Promise<{
  env: SyncEnv
  a: SyncPeer
  b: SyncPeer
  rcId: string
  rc: ConflictRecord
}> {
  const env = await makeEnv()
  const a = env.addPeer('a')
  const b = env.addPeer('b')
  await a.writeVault(mkVault([mkEntry('x1', { note: 'base', issuer: 'iss', label: 'lbl' }), mkEntry('y1', { order: 1 })]))
  await sync(a)
  await sync(b)
  await edit(a, (v) => { findEntry(v, 'x1').note = opts.noteA ?? 'A-note'; v.updatedAt = 2001 })
  await edit(b, (v) => { findEntry(v, 'x1').note = opts.noteB ?? 'B-note'; v.updatedAt = 2002 })
  if ((opts.syncOrder ?? 'ab') === 'ab') {
    await sync(a)
    await sync(b)
  } else {
    await sync(b)
    await sync(a)
  }
  await drain([a, b])
  expect(await converged([a, b])).toBe(true)
  const stateA = await a.readState()
  const stateB = await b.readState()
  const conflictsA = stateA.workingMeta.conflicts
  const conflictsB = stateB.workingMeta.conflicts
  expect(conflictsA).toHaveLength(1)
  expect(conflictsB).toHaveLength(1)
  expect(conflictsA[0]!.id).toBe(conflictsB[0]!.id)
  const rc = conflictsA[0]!
  return { env, a, b, rcId: rc.id, rc }
}

/** 以宿主同款方式（vault+workingMeta 一起改）解决冲突：pick 0|1 选择 sorted sides 下标。 */
async function resolveOn(
  peer: SyncPeer,
  pick: 0 | 1,
  conflictId?: string,
  stampOverride?: { logicalTime: number; deviceId: string },
): Promise<{ rc: ConflictRecord; stamp: { logicalTime: number; deviceId: string } }> {
  const state = await peer.readState()
  const vault = await peer.readVault()
  const unresolved = state.workingMeta.conflicts.filter((c) => !c.resolved).sort((x, y) => compareId(x.id, y.id))
  const rc = conflictId === undefined ? unresolved[0] : unresolved.find((c) => c.id === conflictId)
  if (rc === undefined) throw new Error('测试前置：未找到未解决冲突')
  const stamp = stampOverride ?? { logicalTime: (state.headDoc?.logicalTime ?? 0) + 1, deviceId: peer.deviceId }
  const res = resolveConflict(vault, state.workingMeta, rc.id, pick, stamp, peer.clock.now())
  await peer.writeVault(res.vault)
  await peer.writeState({ ...state, workingMeta: res.meta })
  return { rc, stamp }
}

describe('I-01 碰撞身份：两端同 id、记录字段完整、不重复', () => {
  it('A/B 同改 X.note：两端 RC 同确定性 id 且字段完整；重复同步稳定不新增', { timeout: 30_000 }, async () => {
    const { env, a, b, rc, rcId } = await setupConflict()
    // 碰撞 id = 确定性身份（排序后的双方 stamp + 等戳值决胜，与 mergeState 同口径）
    const expectedId = makeConflictIdSync(
      'entry', 'x1', 'note',
      [rc.sides[0]!.stamp, rc.sides[1]!.stamp],
      [rc.sides[0]!.value, rc.sides[1]!.value],
    )
    expect(rcId).toBe(expectedId)
    expect(rc).toMatchObject({
      kind: 'entry',
      targetId: 'x1',
      field: 'note',
      base: 'base',
      winner: 1,
    })
    expect(rc.sides[0]!.value).toBe('A-note')
    expect(rc.sides[1]!.value).toBe('B-note')
    // 双方本地提交均为基于根的逻辑时间 2，按 deviceId 升序：dev-a < dev-b
    expect(rc.sides[0]!.stamp).toEqual({ logicalTime: 2, deviceId: 'dev-a' })
    expect(rc.sides[1]!.stamp).toEqual({ logicalTime: 2, deviceId: 'dev-b' })
    expect(rc.resolved).toBe(false)
    expect(rc.resolvedStamp).toBeNull()
    // 两端 RC 集合完全一致（长度 1，不因合并顺序出现两条）
    expect((await b.readState()).workingMeta.conflicts).toEqual((await a.readState()).workingMeta.conflicts)
    const mark = env.server.mark()
    await drain([a, b])
    expect((await a.readState()).workingMeta.conflicts).toHaveLength(1)
    expectZeroWrite(env.server, mark)
    await assertAllInvariants({ instances: [a, b], server: env.server })
  })

  it('反向同步顺序（B→A）生成同一冲突 id 与同一规范化结果', async () => {
    const r1 = await setupConflict({ syncOrder: 'ab' })
    const r2 = await setupConflict({ syncOrder: 'ba' })
    expect(r2.rcId).toBe(r1.rcId)
    expect((await convergenceSnapshot(r2.a)).meta).toBe((await convergenceSnapshot(r1.a)).meta)
    expect((await convergenceSnapshot(r2.b)).vault).toBe((await convergenceSnapshot(r1.a)).vault)
  })
})

describe('I-02 选择一方并标 resolved：新修订传播到对端', () => {
  it('A 选择 side 0 并 sync：新修订含 resolved/resolvedStamp；B 同步后同 id 已解决、计数下降、其它字段不丢', { timeout: 30_000 }, async () => {
    const { env, a, b, rcId } = await setupConflict()
    const beforeHead = (await a.readState()).localHead
    const { stamp } = await resolveOn(a, 0)
    const ra = notBusy(await sync(a))
    expect(ra.action).toBe('uploaded')
    expect(ra.newRevisionId).toBeDefined()
    expect(ra.newRevisionId).not.toBe(beforeHead)
    const headA = (await a.readState()).headDoc!
    const rcHead = headA.conflicts.find((c) => c.id === rcId)!
    expect(rcHead.resolved).toBe(true)
    expect(rcHead.resolvedStamp).toEqual(stamp)
    expect(findEntry(await a.readVault(), 'x1').note).toBe('A-note')
    // 其它字段保持不变
    expect(findEntry(await a.readVault(), 'x1').issuer).toBe('iss')
    expect(findEntry(await a.readVault(), 'x1').label).toBe('lbl')

    expect((await sync(b)).action).toBe('downloaded')
    const stateB = await b.readState()
    const rcB = stateB.workingMeta.conflicts.find((c) => c.id === rcId)!
    expect(stateB.workingMeta.conflicts.filter((c) => !c.resolved)).toHaveLength(0)
    expect(rcB.resolved).toBe(true)
    expect(rcB.resolvedStamp).toEqual(stamp)
    expect(findEntry(await b.readVault(), 'x1').note).toBe('A-note')
    expect(findEntry(await b.readVault(), 'x1').issuer).toBe('iss')
    expect(await converged([a, b])).toBe(true)
    await assertAllInvariants({ instances: [a, b], server: env.server })
  })
})

describe('I-03 仅确认解决（字段值已等于 winner，值不变）仍提交并传播', () => {
  it('A 选 winner 侧确认解决：脏判定成立（meta 变化）→ 新修订上传；B 看到同 id 已解决；之后零写', { timeout: 30_000 }, async () => {
    const { env, a, b, rc, rcId } = await setupConflict()
    const vaultBefore = await a.readVault()
    expect(findEntry(vaultBefore, 'x1').note).toBe(rc.sides[rc.winner]!.value)
    expect(rc.sides[rc.winner]!.value).toBe('B-note')
    const { stamp } = await resolveOn(a, rc.winner)
    // 字段值未变（仍为 winner 值）
    expect(findEntry(await a.readVault(), 'x1').note).toBe('B-note')
    const headBefore = (await a.readState()).localHead
    const ra = notBusy(await sync(a))
    expect(ra.action).toBe('uploaded')
    expect(ra.newRevisionId).toBeDefined()
    expect(ra.newRevisionId).not.toBe(headBefore)
    expect((await a.readState()).headDoc!.conflicts.find((c) => c.id === rcId)!.resolved).toBe(true)
    expect((await a.readState()).headDoc!.conflicts.find((c) => c.id === rcId)!.resolvedStamp).toEqual(stamp)

    expect((await sync(b)).action).toBe('downloaded')
    expect((await b.readState()).workingMeta.conflicts.find((c) => c.id === rcId)!.resolved).toBe(true)
    expect((await b.readState()).workingMeta.conflicts.filter((c) => !c.resolved)).toHaveLength(0)
    expect(await converged([a, b])).toBe(true)
    // 稳态零写
    const mark = env.server.mark()
    expect(notBusy(await sync(a)).action).toBe('in-sync')
    expect(notBusy(await sync(b)).action).toBe('in-sync')
    expectZeroWrite(env.server, mark)
  })
})

describe('I-04 解决与对端新编辑并发：新 stamp 产生新冲突 id，不吞新改动', () => {
  it('A 解决旧冲突并同步；B 以新 stamp 改同字段后同步：旧记录保持 resolved，新 id 记录 unresolved 且保存双方值', { timeout: 30_000 }, async () => {
    const { env, a, b, rcId } = await setupConflict()
    // A 选择自己的值（side 0）并解决
    await resolveOn(a, 0)
    expect(notBusy(await sync(a)).action).toBe('uploaded')
    // B 仍停留在旧收敛态，用新 stamp 改同字段为 B-new
    await edit(b, (v) => { findEntry(v, 'x1').note = 'B-new'; v.updatedAt = 3000 })
    expect(notBusy(await sync(b)).action).toBe('merged')
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    const meta = (await a.readState()).workingMeta
    const oldRc = meta.conflicts.find((c) => c.id === rcId)!
    expect(oldRc.resolved).toBe(true)
    expect(oldRc.resolvedStamp).not.toBeNull()
    const others = meta.conflicts.filter((c) => c.id !== rcId)
    expect(others).toHaveLength(1)
    const newRc = others[0]!
    expect(newRc.id).not.toBe(rcId)
    expect(newRc.field).toBe('note')
    expect(newRc.resolved).toBe(false)
    expect(newRc.sides.map((s) => s.value).sort()).toEqual(['A-note', 'B-new'])
    // B 的新改动不丢：最终值取新冲突胜者（B-new），败者 A-note 亦在 RC 中
    expect(findEntry(await a.readVault(), 'x1').note).toBe('B-new')
    expect((await b.readState()).workingMeta.conflicts).toEqual(meta.conflicts)
    // 重复同步不再新增冲突
    await drain([a, b])
    expect((await a.readState()).workingMeta.conflicts).toHaveLength(2)
    await assertAllInvariants({ instances: [a, b], server: env.server })
  })
})

describe('I-05 两端并发解决并各自改同字段：旧 resolved OR 单调、新冲突独立', () => {
  it('双方都解决旧 RC（选边不同）且改字段：旧 RC resolved=true/resolvedStamp 取全序大者；新 RC 独立未解决', { timeout: 30_000 }, async () => {
    const { env, a, b, rcId } = await setupConflict()
    const { stamp: stampA } = await resolveOn(a, 0)
    const { stamp: stampB } = await resolveOn(b, 1)
    // 双方各自把字段改成新的不同值（基于各自选边值）
    await edit(a, (v) => { findEntry(v, 'x1').note = 'A-new'; v.updatedAt = 4001 })
    await edit(b, (v) => { findEntry(v, 'x1').note = 'B-new'; v.updatedAt = 4002 })
    expect(notBusy(await sync(a)).action).toBe('uploaded')
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    const meta = (await a.readState()).workingMeta
    const oldRc = meta.conflicts.find((c) => c.id === rcId)!
    expect(oldRc.resolved).toBe(true)
    expect(oldRc.resolvedStamp).toEqual(stampB.logicalTime >= stampA.logicalTime ? (stampB.logicalTime > stampA.logicalTime || stampB.deviceId >= stampA.deviceId ? stampB : stampA) : stampA)
    // 新字段冲突为新 id，resolved 状态独立（未解决）
    const newRcs = meta.conflicts.filter((c) => c.id !== rcId)
    expect(newRcs.length).toBeGreaterThanOrEqual(1)
    for (const c of newRcs) {
      expect(c.resolved).toBe(false)
      expect(c.sides.map((s) => s.value).sort()).toEqual(['A-new', 'B-new'])
    }
    const finalNote = findEntry(await a.readVault(), 'x1').note
    expect(['A-new', 'B-new']).toContain(finalNote)
    expect((await b.readState()).workingMeta.conflicts).toEqual(meta.conflicts)
    // 重复合并稳定：旧 resolved 不回退
    await drain([a, b])
    await drain([a, b])
    expect((await a.readState()).workingMeta.conflicts.find((c) => c.id === rcId)!.resolved).toBe(true)
    await assertAllInvariants({ instances: [a, b], server: env.server })
  })
})

describe('I-06 resolved OR 单调与 resolvedStamp 取大（含反向合并/重复合并稳定）', () => {
  async function runDirection(order: 'ab' | 'ba'): Promise<string> {
    const { env, a, b, rcId } = await setupConflict()
    // 构造：A 的 workingMeta 中旧 RC resolved=true 且 resolvedStamp 较小（lt1）；B 未解决
    const stateA = await a.readState()
    const metaA = JSON.parse(JSON.stringify(stateA.workingMeta)) as typeof stateA.workingMeta
    const rcA = metaA.conflicts.find((c) => c.id === rcId)!
    rcA.resolved = true
    rcA.resolvedStamp = { logicalTime: 1, deviceId: 'dev-a' }
    await a.writeState({ ...stateA, workingMeta: metaA })
    // B 同时改另一字段，迫使发生真实合并（而非快进）
    await edit(b, (v) => { findEntry(v, 'y1').note = 'B-side'; v.updatedAt = 5000 })
    if (order === 'ab') {
      expect(notBusy(await sync(a)).action).toBe('uploaded')
      notBusy(await sync(b))
    } else {
      expect(notBusy(await sync(b)).action).toBe('uploaded')
      notBusy(await sync(a))
    }
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    const meta = (await a.readState()).workingMeta
    const rc = meta.conflicts.find((c) => c.id === rcId)!
    expect(rc.resolved).toBe(true)
    expect(rc.resolvedStamp).toEqual({ logicalTime: 1, deviceId: 'dev-a' })
    expect(findEntry(await a.readVault(), 'y1').note).toBe('B-side')
    // 反向再合并 + 重复合并稳定不回退
    const mark = env.server.mark()
    expect(notBusy(await sync(a)).action).toBe('in-sync')
    expect(notBusy(await sync(b)).action).toBe('in-sync')
    expectZeroWrite(env.server, mark)
    expect((await a.readState()).workingMeta.conflicts.find((c) => c.id === rcId)!.resolved).toBe(true)
    expect((await b.readState()).workingMeta.conflicts.find((c) => c.id === rcId)!.resolved).toBe(true)
    return (await convergenceSnapshot(a)).meta
  }

  it('A 先/B 先两种合并方向均得 resolved=true + resolvedStamp 小者保留（单调 OR、取大）且结果一致', { timeout: 60_000 }, async () => {
    const metaAb = await runDirection('ab')
    const metaBa = await runDirection('ba')
    expect(metaAb).toBe(metaBa)
    const parsed = JSON.parse(metaAb) as { conflicts: ConflictRecord[] }
    const rc = parsed.conflicts[0]!
    expect(rc.resolved).toBe(true)
    expect(rc.resolvedStamp).toEqual({ logicalTime: 1, deviceId: 'dev-a' })
  })
})

describe('I-07 已解决冲突超 100 条裁剪：保留最新 100、未解决全保留、两端一致', () => {
  it('105 resolved + 5 unresolved 经合并裁剪：按 resolvedStamp 保留最新 100，未解决 5 条全保留，体积下降', { timeout: 60_000 }, async () => {
    const env = await makeEnv()
    const conflicts: ConflictRecord[] = []
    const mk = (field: string, resolved: boolean, resolvedStamp: ConflictRecord['resolvedStamp']): ConflictRecord => {
      const sides: ConflictRecord['sides'] = [
        { value: 'v0', stamp: { logicalTime: 1, deviceId: 'dev-x' } },
        { value: 'v1', stamp: { logicalTime: 2, deviceId: 'dev-y' } },
      ]
      return {
        id: makeConflictIdSync('entry', 'x1', field, [sides[0].stamp, sides[1].stamp], [sides[0].value, sides[1].value]),
        kind: 'entry',
        targetId: 'x1',
        field,
        base: 'base',
        sides,
        winner: 1,
        resolved,
        resolvedStamp,
      }
    }
    for (let i = 0; i < 105; i++) conflicts.push(mk(`r${String(i).padStart(3, '0')}`, true, { logicalTime: i + 1, deviceId: 'dev-seed' }))
    for (let i = 0; i < 5; i++) conflicts.push(mk(`u${i}`, false, null))
    const doc: RevisionDoc = {
      format: 1,
      id: 'cap-root',
      parents: [],
      deviceId: 'dev-seed',
      generation: 1,
      logicalTime: 1,
      createdAt: 1000,
      ...snapshotFromVault(mkVault([mkEntry('x1', { note: 'base' })]), { logicalTime: 1, deviceId: 'dev-seed' }),
      conflicts,
    }
    env.server.seedObject(`${env.root}/revisions/cap-root.rev`, await encodeRevisionDoc(doc, env.password, 'fast'))
    env.server.seedObject(
      `${env.root}/refs/dev-seed.json`,
      new TextEncoder().encode(JSON.stringify({ format: 1, head: 'cap-root', updatedAt: 1 })),
    )
    const a = env.addPeer('a')
    const b = env.addPeer('b')
    expect(notBusy(await sync(a)).action).toBe('downloaded')
    expect(notBusy(await sync(b)).action).toBe('downloaded')
    // 下载不裁剪（保留 110 条原始记录）
    expect((await a.readState()).workingMeta.conflicts).toHaveLength(110)

    // 双端各自修改不同字段后合并，触发 mergeConflicts 裁剪
    await edit(a, (v) => { findEntry(v, 'x1').note = 'A'; v.updatedAt = 2001 })
    await edit(b, (v) => { findEntry(v, 'x1').issuer = 'B'; v.updatedAt = 2002 })
    expect(notBusy(await sync(a)).action).toBe('uploaded')
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)

    for (const p of [a, b]) {
      const meta = (await p.readState()).workingMeta
      expect(meta.conflicts).toHaveLength(105)
      const unresolved = meta.conflicts.filter((c) => !c.resolved)
      const resolved = meta.conflicts.filter((c) => c.resolved)
      expect(unresolved.map((c) => c.field).sort()).toEqual(['u0', 'u1', 'u2', 'u3', 'u4'])
      expect(resolved).toHaveLength(100)
      const keptTimes = resolved.map((c) => c.resolvedStamp!.logicalTime).sort((x, y) => x - y)
      expect(keptTimes).toEqual(Array.from({ length: 100 }, (_, i) => i + 6))
      expect(meta.conflicts.length).toBeLessThan(110)
      // 裁剪后修订文档同样只携带 105 条
      expect((await p.readState()).headDoc!.conflicts).toHaveLength(105)
    }
    expect(canonicalMeta((await a.readState()).workingMeta)).toBe(canonicalMeta((await b.readState()).workingMeta))
    expect(canonicalJson(stripVaultRev(await a.readVault()))).toBe(canonicalJson(stripVaultRev(await b.readVault())))
    await assertAllInvariants({ instances: [a, b], server: env.server })
  })
})
