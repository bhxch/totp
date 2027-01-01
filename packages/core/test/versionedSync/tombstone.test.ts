// packages/core/test/versionedSync/tombstone.test.ts
// Task 8：墓碑语义与降级合并 H-01..H-07（引擎级，真实 HTTP）。
import { afterEach, describe, expect, it } from 'vitest'
import type { OtpEntry, Tag, Vault } from '../../src/model'
import type { SyncPeer } from './helpers/syncFixture'
import { createSyncEnv, edit, sync, converged, drain, type SyncEnv } from './helpers/syncFixture'
import { expectZeroWrite } from './helpers/webdavAssertions'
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

async function setupBase(base: Vault): Promise<{ env: SyncEnv; a: SyncPeer; b: SyncPeer }> {
  const env = await makeEnv()
  const a = env.addPeer('a')
  await a.writeVault(base)
  await sync(a)
  const b = env.addPeer('b')
  await sync(b)
  return { env, a, b }
}

function entryIds(vault: Vault): string[] {
  return vault.entries.map((e) => e.uuid).sort()
}

describe('H-01 新实例仅凭当前头快照/墓碑同步，不复活已删条目', () => {
  it('C 从零同步不含已删 X；C 新增后再同步仍不复活 X，墓碑一致', { timeout: 30_000 }, async () => {
    const { env, a, b } = await setupBase(mkVault([mkEntry('x'), mkEntry('o', { order: 1 })], [mkTag('t1', 'Work')]))
    await edit(a, (v) => { v.entries = v.entries.filter((e) => e.uuid !== 'x') })
    const deleted = notBusy(await sync(a))
    const tombstone = deleted.state.headDoc!.tombstones.find((t) => t.kind === 'entry' && t.id === 'x')!
    expect(tombstone).toBeDefined()
    // 新实例 C 从零同步：仅凭当前头快照获得墓碑
    const c = env.addPeer('c')
    const rc = notBusy(await sync(c))
    expect(rc.action).toBe('downloaded')
    expect(entryIds(await c.readVault())).toEqual(['o'])
    expect(rc.state.headDoc!.tombstones).toContainEqual(tombstone)
    // C 本地新增条目后同步：X 不复活，墓碑保留
    await edit(c, (v) => { v.entries.push(mkEntry('n1', { order: 2 })); v.updatedAt = 2001 })
    const rc2 = notBusy(await sync(c))
    expect(rc2.action).toBe('uploaded')
    expect(entryIds(await c.readVault())).toEqual(['n1', 'o'])
    expect(rc2.state.headDoc!.tombstones).toContainEqual(tombstone)
    await drain([a, b, c])
    expect(await converged([a, b, c])).toBe(true)
    await inv(env, [a, b, c])
    const states = await Promise.all([a, b, c].map((p) => p.readState()))
    for (const s of states) expect(s.workingMeta.tombstones).toContainEqual(tombstone)
    expect(entryIds(await a.readVault())).toEqual(['n1', 'o'])
    expect(entryIds(await b.readVault())).toEqual(['n1', 'o'])
  })
})

describe('H-02 祖先缺失降级 + 墓碑：删/改碰撞不静默复活也不静默丢失', () => {
  it('B 不知删除而修改 X，base 不可得走降级：X 被删除且 B 的修改保留在冲突记录中', { timeout: 30_000 }, async () => {
    const { env, a, b } = await setupBase(mkVault([mkEntry('x', { note: 'base-note' })]))
    // A: R -> A1（改 issuer）-> D（删 X）；随后删除 A1 使 B 的所需祖先不可得
    await edit(a, (v) => { findEntry(v, 'x').issuer = 'a1'; v.updatedAt = 2001 })
    const a1 = notBusy(await sync(a)).newRevisionId!
    await edit(a, (v) => { v.entries = v.entries.filter((e) => e.uuid !== 'x'); v.updatedAt = 2002 })
    const dRes = notBusy(await sync(a))
    const tomb = dRes.state.headDoc!.tombstones.find((t) => t.id === 'x')!
    expect(tomb.stamp.logicalTime).toBe(3)
    env.server.deleteObject(`${env.root}/revisions/${a1}.rev`)
    // B 离线修改 X（本地不知删除）
    await edit(b, (v) => { findEntry(v, 'x').note = 'b-modified'; findEntry(v, 'x').order = 5; v.updatedAt = 2003 })
    const rb = notBusy(await sync(b))
    expect(rb.action).toBe('merged')
    const vb = await b.readVault()
    expect(vb.entries.some((e) => e.uuid === 'x')).toBe(false)
    expect(rb.state.headDoc!.tombstones).toContainEqual(tomb)
    // 修改内容必须保存在冲突记录败者侧，不得静默丢失
    const conflicts = rb.state.workingMeta.conflicts
    expect(conflicts.length).toBeGreaterThan(0)
    expect(conflicts.some((c) => c.targetId === 'x' && JSON.stringify(c).includes('b-modified'))).toBe(true)
    // A 同步收敛，两端墓碑与冲突一致，后续稳定
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    await inv(env, [a, b], { allowMissingParents: true, historyWindow: 0 })
    const sa = await a.readState()
    const sb = await b.readState()
    expect(sb.workingMeta.tombstones).toContainEqual(tomb)
    expect(sa.workingMeta.tombstones).toContainEqual(tomb)
    expect((await a.readVault()).entries.some((e) => e.uuid === 'x')).toBe(false)
    const mark = env.server.mark()
    expect(notBusy(await sync(a)).action).toBe('in-sync')
    expect(notBusy(await sync(b)).action).toBe('in-sync')
    expectZeroWrite(env.server, mark)
  })
})

describe('H-03 双方都删与重建同 uuid', () => {
  it('双方都删 X/T 后墓碑一致；A 同 uuid 重建 X 移除墓碑并保留新内容', { timeout: 30_000 }, async () => {
    const { env, a, b } = await setupBase(mkVault([mkEntry('x'), mkEntry('o', { order: 1 })], [mkTag('t1', 'Work')]))
    await edit(a, (v) => {
      v.entries = v.entries.filter((e) => e.uuid !== 'x')
      v.tags = []
      v.updatedAt = 2001
    })
    await edit(b, (v) => {
      v.entries = v.entries.filter((e) => e.uuid !== 'x')
      v.tags = []
      v.updatedAt = 2002
    })
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    await inv(env, [a, b])
    const sa = await a.readState()
    const tombX = sa.workingMeta.tombstones.find((t) => t.kind === 'entry' && t.id === 'x')
    const tombT = sa.workingMeta.tombstones.find((t) => t.kind === 'tag' && t.id === 't1')
    expect(tombX).toBeDefined()
    expect(tombT).toBeDefined()
    expect((await b.readState()).workingMeta.tombstones).toEqual(sa.workingMeta.tombstones)
    // A 重建 X（同 uuid 新内容）
    await edit(a, (v) => {
      v.entries.push(mkEntry('x', { note: 'reborn', order: 9 }))
      v.updatedAt = 3001
    })
    const r = notBusy(await sync(a))
    expect(r.action).toBe('uploaded')
    expect(r.state.headDoc!.tombstones.some((t) => t.kind === 'entry' && t.id === 'x')).toBe(false)
    expect(r.state.headDoc!.tombstones.some((t) => t.kind === 'tag' && t.id === 't1')).toBe(true)
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    await inv(env, [a, b])
    const vb = await b.readVault()
    expect(findEntry(vb, 'x').note).toBe('reborn')
    expect(findEntry(vb, 'x').order).toBe(9)
    expect(vb.tags).toEqual([])
    expect((await b.readState()).workingMeta.tombstones.some((t) => t.kind === 'entry' && t.id === 'x')).toBe(false)
  })
})

describe('H-04 墓碑随快照复制且清理不丢墓碑', () => {
  it('连续多轮修订 + 历史清理删除旧修订后，最新头仍保留墓碑且新实例不复活', { timeout: 30_000 }, async () => {
    const env = await makeEnv()
    const a = env.addPeer('a')
    await a.writeVault(mkVault([mkEntry('x'), mkEntry('o', { order: 1 })]))
    await sync(a)
    await edit(a, (v) => { v.entries = v.entries.filter((e) => e.uuid !== 'x'); v.updatedAt = 2001 })
    const del = notBusy(await sync(a, { historyWindow: 2 }))
    const tomb = del.state.headDoc!.tombstones.find((t) => t.id === 'x')!
    expect(tomb).toBeDefined()
    // 再推进多轮修订（每轮 GC window=2），使旧修订被清理
    for (let i = 0; i < 5; i++) {
      await edit(a, (v) => {
        const o = findEntry(v, 'o')
        o.note = `round-${i}`
        o.updatedAt = 3000 + i
        v.updatedAt = 3000 + i
      })
      const r = notBusy(await sync(a, { historyWindow: 2 }))
      expect(r.state.headDoc!.tombstones).toContainEqual(tomb)
    }
    const graph = await env.loadGraph()
    expect(graph.nodes.size).toBeLessThan(7)
    // 最新头修订仍包含墓碑
    const headId = (await a.readState()).localHead!
    expect(graph.nodes.get(headId)!.tombstones).toContainEqual(tomb)
    const b = env.addPeer('b')
    const rb = notBusy(await sync(b))
    expect(rb.action).toBe('downloaded')
    expect((await b.readVault()).entries.map((e) => e.uuid)).toEqual(['o'])
    expect(rb.state.headDoc!.tombstones).toContainEqual(tomb)
    await edit(b, (v) => { v.entries.push(mkEntry('n1', { order: 2 })) })
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    await inv(env, [a, b], { allowMissingParents: true, historyWindow: 2 })
    expect((await a.readVault()).entries.some((e) => e.uuid === 'x')).toBe(false)
    expect((await a.readState()).workingMeta.tombstones).toContainEqual(tomb)
  })
})

describe('H-05 标签墓碑生命周期', () => {
  it('删除/重建标签墓碑与条目一致；引用该标签的条目 tagIds 不损坏', { timeout: 30_000 }, async () => {
    const { env, a, b } = await setupBase(mkVault([mkEntry('e1', { tagIds: ['t1'] })], [mkTag('t1', 'Work')]))
    await edit(a, (v) => { v.tags = []; v.updatedAt = 2001 })
    const del = notBusy(await sync(a))
    const tomb = del.state.headDoc!.tombstones.find((t) => t.kind === 'tag' && t.id === 't1')!
    expect(tomb).toBeDefined()
    expect(findEntry(del.state.headDoc!.vault, 'e1').tagIds).toEqual(['t1'])
    notBusy(await sync(b))
    expect(await converged([a, b])).toBe(true)
    await inv(env, [a, b])
    expect((await b.readVault()).tags).toEqual([])
    expect((await b.readState()).workingMeta.tombstones).toContainEqual(tomb)
    expect(findEntry(await b.readVault(), 'e1').tagIds).toEqual(['t1'])
    // 同 id 重建标签：移除墓碑并保留新名称
    await edit(a, (v) => { v.tags = [mkTag('t1', 'Reborn')]; v.updatedAt = 2002 })
    const re = notBusy(await sync(a))
    expect(re.state.headDoc!.tombstones.some((t) => t.kind === 'tag' && t.id === 't1')).toBe(false)
    notBusy(await sync(b))
    expect(await converged([a, b])).toBe(true)
    expect(findEntry(await b.readVault(), 'e1').tagIds).toEqual(['t1'])
    expect((await b.readVault()).tags).toEqual([{ id: 't1', name: 'Reborn' }])
    // 双方都删除同一标签：墓碑一致
    await edit(a, (v) => { v.tags = []; v.updatedAt = 2003 })
    await edit(b, (v) => { v.tags = []; v.updatedAt = 2004 })
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    expect((await a.readState()).workingMeta.tombstones).toContainEqual(
      expect.objectContaining({ kind: 'tag', id: 't1' }),
    )
    expect((await a.readState()).workingMeta.tombstones).toEqual((await b.readState()).workingMeta.tombstones)
  })
})

describe('H-06 降级 base 不可得：逐字段比较、冲突与胜者全序', () => {
  it('同 id 双方不同字段/同字段不同值：相同字段直用、不同字段记 RC、胜者按 stamp 全序', { timeout: 30_000 }, async () => {
    const { env, a, b } = await setupBase(
      mkVault([mkEntry('x', { issuer: 'I', label: 'L', note: 'N' })]),
    )
    // A: R -> A1(issuer=A-issuer) -> A2(note=A-note)；删除 A1 造成降级
    await edit(a, (v) => { findEntry(v, 'x').issuer = 'A-issuer'; v.updatedAt = 2001 })
    const a1 = notBusy(await sync(a)).newRevisionId!
    await edit(a, (v) => { findEntry(v, 'x').note = 'A-note'; v.updatedAt = 2002 })
    const a2 = notBusy(await sync(a)).newRevisionId!
    env.server.deleteObject(`${env.root}/revisions/${a1}.rev`)
    // B 离线基于 R 修改 issuer（与 A 同字段冲突）与 label（相对 R 仅 B 改动）
    await edit(b, (v) => {
      const x = findEntry(v, 'x')
      x.issuer = 'B-issuer'
      x.label = 'B-label'
      v.updatedAt = 2003
    })
    const rb = notBusy(await sync(b))
    expect(rb.action).toBe('merged')
    const mergedId = rb.newRevisionId!
    expect(mergedId).toBeDefined()
    const mergedX = findEntry(await b.readVault(), 'x')
    // 不同字段均保留（逐字段胜者）：issuer 冲突按 stamp (lt2 tie: dev-b > dev-a) 取 B；note 取 A(lt3)
    expect(mergedX.issuer).toBe('B-issuer')
    expect(mergedX.note).toBe('A-note')
    expect(mergedX.label).toBe('B-label')
    // 相同字段直用
    expect(mergedX.secret).toBe('JBSWY3DPEHPK3PXP')
    expect(mergedX.algorithm).toBe('SHA1')
    // 降级冲突：label 相对 base 仅 B 改动也产生 RC（base=null 可观测特征）；issuer/note 均有 RC
    const conflicts = rb.state.workingMeta.conflicts
    const byField = new Map(conflicts.map((c) => [c.field, c]))
    for (const field of ['issuer', 'label', 'note']) {
      expect(byField.has(field), `缺 ${field} 冲突`).toBe(true)
    }
    expect(JSON.stringify([...conflicts])).toContain('A-issuer')
    expect(JSON.stringify([...conflicts])).toContain('B-issuer')
    // 胜者与最终字段值一致
    for (const c of conflicts) {
      const winner = c.sides[c.winner]!.value
      const actual = (mergedX as unknown as Record<string, unknown>)[c.field]
      expect(actual).toEqual(winner)
    }
    // 两端收敛一致（冲突与值）
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    await inv(env, [a, b], { allowMissingParents: true, historyWindow: 0 })
    expect(findEntry(await a.readVault(), 'x').issuer).toBe('B-issuer')
    expect(findEntry(await a.readVault(), 'x').note).toBe('A-note')
    expect(findEntry(await a.readVault(), 'x').label).toBe('B-label')
    const sa = await a.readState()
    const sb = await b.readState()
    expect(sa.localHead).toBe(mergedId)
    expect(sb.localHead).toBe(mergedId)
    expect(sa.headDoc!.id).toBe(mergedId)
    expect(sb.headDoc!.id).toBe(mergedId)
    const graph = await env.loadGraph()
    expect(graph.isAncestor(a2, mergedId)).toBe(true)
    const mergedDoc = graph.nodes.get(mergedId)!
    expect(findEntry(mergedDoc.vault, 'x').issuer).toBe('B-issuer')
    expect(findEntry(mergedDoc.vault, 'x').note).toBe('A-note')
    expect(findEntry(mergedDoc.vault, 'x').label).toBe('B-label')
    expect(findEntry(sa.headDoc!.vault, 'x')).toEqual(mergedX)
  })
})

describe('H-07 降级 base 不可得：缺失不推断删除（并集），与墓碑删除对照', () => {
  it('仅一侧有 X/Y 均保留、双方都没有的 Z 不产生；有墓碑的 D 被删除并记 RC', { timeout: 30_000 }, async () => {
    const { env, a, b } = await setupBase(mkVault([mkEntry('d', { note: 'root-d' })]))
    // A: R -> A1(加 tmp) -> AX(加 X + 删 D)；删除 A1 造成降级
    await edit(a, (v) => { v.entries.push(mkEntry('tmp', { order: 1 })); v.updatedAt = 2001 })
    const a1 = notBusy(await sync(a)).newRevisionId!
    await edit(a, (v) => {
      v.entries = v.entries.filter((e) => e.uuid !== 'd')
      v.entries.push(mkEntry('x', { order: 2 }))
      v.updatedAt = 2002
    })
    const ax = notBusy(await sync(a)).newRevisionId!
    env.server.deleteObject(`${env.root}/revisions/${a1}.rev`)
    // B 离线只加 Y（从未有 X、Z，仍有 D 且无墓碑）
    await edit(b, (v) => { v.entries.push(mkEntry('y', { order: 3 })); v.updatedAt = 2003 })
    const rb = notBusy(await sync(b))
    expect(rb.action).toBe('merged')
    const vb = await b.readVault()
    const ids = vb.entries.map((e) => e.uuid).sort()
    // 仅凭缺失不推断删除：X/Y（以及 A 分支的 tmp）并集保留；Z 不凭空产生
    expect(ids).toContain('x')
    expect(ids).toContain('y')
    expect(ids).toContain('tmp')
    expect(ids).not.toContain('z')
    // 与有墓碑删除的对照：D 有墓碑（stamp lt3 > B present lt1）→ 删除并记 present 冲突
    expect(ids).not.toContain('d')
    expect(rb.state.headDoc!.tombstones).toContainEqual(
      expect.objectContaining({ kind: 'entry', id: 'd' }),
    )
    expect(rb.state.headDoc!.tombstones.some((t) => t.id === 'x' || t.id === 'y' || t.id === 'z')).toBe(false)
    expect(rb.state.workingMeta.conflicts.some((c) => c.targetId === 'd')).toBe(true)
    // A 收敛且内容不丢
    await drain([a, b])
    expect(await converged([a, b])).toBe(true)
    await inv(env, [a, b], { allowMissingParents: true, historyWindow: 0 })
    const va = await a.readVault()
    expect(va.entries.map((e) => e.uuid).sort()).toEqual(ids)
    expect([(await a.readState()).localHead, (await b.readState()).localHead].every(Boolean)).toBe(true)
    expect(ax).toBeTruthy()
  })
})
