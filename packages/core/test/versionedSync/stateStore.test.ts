// packages/core/test/versionedSync/stateStore.test.ts
// Task 4：本地版本化同步状态密封存储
import { describe, expect, it, vi } from 'vitest'
import { createMemoryStorage } from '../../src/storage/memory'
import { emptyMeta, snapshotFromVault } from '../../src/sync/versioned/stamps'
import type { RevisionDoc, VersionedSyncState } from '../../src/sync/versioned/types'
import {
  VERSIONED_SYNC_STATE_KEY,
  emptyVersionedSyncState,
  loadVersionedSyncState,
  saveVersionedSyncState,
} from '../../src/sync/versioned/stateStore'
import { clone, conflict, entry, st, tag, vault } from './helpers/task3Fixtures'

function makeDoc(overrides: Partial<RevisionDoc> = {}): RevisionDoc {
  const snap = snapshotFromVault(vault([entry()], [tag('t1', 'Work')], 900), st(3, 'dev-a'))
  return {
    format: 1,
    id: 'r1',
    parents: [],
    deviceId: 'dev-a',
    generation: 1,
    logicalTime: 3,
    createdAt: 1000,
    vault: snap.vault,
    tombstones: [],
    conflicts: [],
    stamps: snap.stamps,
    ...overrides,
  }
}

function makeState(overrides: Partial<VersionedSyncState> = {}): VersionedSyncState {
  return {
    format: 1,
    localHead: 'r1',
    headDoc: makeDoc(),
    workingMeta: emptyMeta(),
    legacyImportedHash: 'abc123',
    pendingPublish: false,
    pendingApplyDoc: null,
    pendingApplyBaseHash: null,
    pendingApplyLegacyHash: null,
    gcUndecodableSeen: [],
    ...overrides,
  }
}

function makeSeal() {
  const calls = { seal: 0, unseal: 0 }
  return {
    calls,
    seal: {
      seal: async (plain: string): Promise<string> => {
        calls.seal++
        return 'ENC[' + btoa(plain) + ']'
      },
      unseal: async (sealed: string): Promise<string> => {
        calls.unseal++
        return atob(sealed.slice(4, -1))
      },
    },
  }
}

describe('emptyVersionedSyncState', () => {
  it('返回缺省空状态且每次全新对象', () => {
    const a = emptyVersionedSyncState()
    const b = emptyVersionedSyncState()
    expect(a).toEqual({
      format: 1,
      localHead: null,
      headDoc: null,
      workingMeta: { tombstones: [], conflicts: [], stamps: { entries: {}, tags: {} } },
      legacyImportedHash: null,
      pendingPublish: false,
      pendingApplyDoc: null,
      pendingApplyBaseHash: null,
      pendingApplyLegacyHash: null,
      gcUndecodableSeen: [],
    })
    expect(a).not.toBe(b)
    expect(a.workingMeta).not.toBe(b.workingMeta)
    expect(a.workingMeta.tombstones).not.toBe(b.workingMeta.tombstones)
  })
})

describe('loadVersionedSyncState / saveVersionedSyncState', () => {
  it('明文往返：按源隔离，未保存源返回空状态', async () => {
    const adapter = createMemoryStorage()
    const sA = makeState()
    const sB = makeState({ localHead: null, headDoc: null, legacyImportedHash: null, pendingPublish: true })
    await saveVersionedSyncState(adapter, 'sourceA', sA)
    await saveVersionedSyncState(adapter, 'sourceB', sB)
    expect(await loadVersionedSyncState(adapter, 'sourceA')).toEqual(sA)
    expect(await loadVersionedSyncState(adapter, 'sourceB')).toEqual(sB)
    expect(await loadVersionedSyncState(adapter, 'missing')).toEqual(emptyVersionedSyncState())
    const raw = await adapter.get(VERSIONED_SYNC_STATE_KEY)
    expect(raw).not.toBeNull()
    expect(Object.keys(JSON.parse(raw!) as Record<string, unknown>).sort()).toEqual(['sourceA', 'sourceB'])
  })

  it('有 seal：落盘为密文且不泄漏明文，seal/unseal 调用符合预期，多源共存', async () => {
    const adapter = createMemoryStorage()
    const { calls, seal } = makeSeal()
    const sA = makeState()
    await saveVersionedSyncState(adapter, 'sA', sA, seal)
    expect(calls).toEqual({ seal: 1, unseal: 0 })
    const raw = await adapter.get(VERSIONED_SYNC_STATE_KEY)
    expect(raw).not.toContain('secret')
    expect(raw).not.toContain('JBSWY3DPEHPK3PXP')
    expect(await loadVersionedSyncState(adapter, 'sA', seal)).toEqual(sA)
    expect(calls).toEqual({ seal: 1, unseal: 1 })

    const sB = makeState({ localHead: null, headDoc: null, pendingPublish: true })
    await saveVersionedSyncState(adapter, 'sB', sB, seal)
    expect(calls).toEqual({ seal: 2, unseal: 2 })
    expect(await loadVersionedSyncState(adapter, 'sA', seal)).toEqual(sA)
    expect(await loadVersionedSyncState(adapter, 'sB', seal)).toEqual(sB)
  })

  it('旧形状缺失 format / pendingPublish / headDoc / legacyImportedHash / workingMeta 时补默认', async () => {
    const adapter = createMemoryStorage()
    await adapter.set(
      VERSIONED_SYNC_STATE_KEY,
      JSON.stringify({
        old: { localHead: null },
        old2: {
          localHead: 'r1',
          headDoc: null,
          workingMeta: emptyMeta(),
          legacyImportedHash: null,
        },
        old3: { format: 1, localHead: undefined, headDoc: undefined, workingMeta: undefined, legacyImportedHash: undefined },
      }),
    )
    expect(await loadVersionedSyncState(adapter, 'old')).toEqual({
      format: 1,
      localHead: null,
      headDoc: null,
      workingMeta: emptyMeta(),
      legacyImportedHash: null,
      pendingPublish: false,
      pendingApplyDoc: null,
      pendingApplyBaseHash: null,
      pendingApplyLegacyHash: null,
      gcUndecodableSeen: [],
    })
    // old2：localHead 非空但 headDoc 缺失 → 错配按损坏状态回落空状态
    expect(await loadVersionedSyncState(adapter, 'old2')).toEqual(emptyVersionedSyncState())
    expect(await loadVersionedSyncState(adapter, 'old3')).toEqual(emptyVersionedSyncState())
  })

  it('旧状态 headDoc 缺 stamps 与 workingMeta 部分/stamps 缺省时归一化补全并排序', async () => {
    const adapter = createMemoryStorage()
    const headDoc = clone(makeDoc()) as unknown as Record<string, unknown>
    delete headDoc['stamps']
    ;(headDoc['vault'] as Record<string, unknown>)['rev'] = 5
    await adapter.set(
      VERSIONED_SYNC_STATE_KEY,
      JSON.stringify({
        normalized: {
          format: 1,
          localHead: 'r1',
          headDoc,
          workingMeta: {
            tombstones: [
              { kind: 'tag', id: 'z', stamp: st(1, 'dev-a') },
              { kind: 'entry', id: 'a', stamp: st(2, 'dev-a') },
            ],
            conflicts: [conflict({ id: 'c2' }), conflict({ id: 'c1' })],
            stamps: {
              entries: { e1: { present: st(9, 'dev-x') }, e2: { fields: { label: st(4, 'dev-y') } } },
              tags: { t1: { present: st(7, 'dev-z') } },
            },
          },
          legacyImportedHash: null,
          pendingPublish: false,
        },
        noStampsMeta: {
          format: 1,
          localHead: null,
          headDoc: null,
          workingMeta: { tombstones: [], conflicts: [] },
          legacyImportedHash: null,
          pendingPublish: false,
        },
      }),
    )
    const loaded = await loadVersionedSyncState(adapter, 'normalized')
    expect(loaded.headDoc).toEqual(makeDoc())
    expect(loaded.headDoc!.vault.rev).toBeUndefined()
    expect(loaded.workingMeta.tombstones.map((t) => `${t.kind}:${t.id}`)).toEqual(['entry:a', 'tag:z'])
    expect(loaded.workingMeta.conflicts.map((c) => c.id)).toEqual(['c1', 'c2'])
    expect(loaded.workingMeta.stamps.entries['e1']).toEqual({ present: st(9, 'dev-x'), fields: {} })
    expect(loaded.workingMeta.stamps.entries['e2']).toEqual({
      present: { logicalTime: 0, deviceId: '' },
      fields: { label: st(4, 'dev-y') },
    })
    expect(loaded.workingMeta.stamps.tags['t1']).toEqual({
      present: st(7, 'dev-z'),
      name: { logicalTime: 0, deviceId: '' },
    })
    expect(await loadVersionedSyncState(adapter, 'noStampsMeta')).toEqual({
      format: 1,
      localHead: null,
      headDoc: null,
      workingMeta: emptyMeta(),
      legacyImportedHash: null,
      pendingPublish: false,
      pendingApplyDoc: null,
      pendingApplyBaseHash: null,
      pendingApplyLegacyHash: null,
      gcUndecodableSeen: [],
    })
  })

  it('adapter.get 抛错、无原始值、空串 → 空状态不抛错', async () => {
    const failing = createMemoryStorage()
    failing.get = async () => {
      throw new Error('storage IO error')
    }
    expect(await loadVersionedSyncState(failing, 's1')).toEqual(emptyVersionedSyncState())

    const empty = createMemoryStorage()
    expect(await loadVersionedSyncState(empty, 's1')).toEqual(emptyVersionedSyncState())
    await empty.set(VERSIONED_SYNC_STATE_KEY, '')
    expect(await loadVersionedSyncState(empty, 's1')).toEqual(emptyVersionedSyncState())
  })

  it('unseal 失败 / 整包 JSON 损坏或非对象 → 空状态不抛错', async () => {
    const { seal } = makeSeal()
    const a = createMemoryStorage()
    await a.set(VERSIONED_SYNC_STATE_KEY, 'ENC[bad]')
    const badSeal = { ...seal, unseal: async () => { throw new Error('no') } }
    expect(await loadVersionedSyncState(a, 's1', badSeal)).toEqual(emptyVersionedSyncState())

    for (const raw of ['{corrupted', '[]', '"str"', '42', 'null']) {
      await a.set(VERSIONED_SYNC_STATE_KEY, raw)
      expect(await loadVersionedSyncState(a, 's1')).toEqual(emptyVersionedSyncState())
    }
  })

  it('unseal 失败/形状非法/旧包读取失败输出可观测告警（含 sourceId，不含密文或原始错误消息）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const a = createMemoryStorage()
      const { seal } = makeSeal()
      await a.set(VERSIONED_SYNC_STATE_KEY, 'ENC[c2VjcmV0LWNpcGhlcg==]')
      const badSeal = { ...seal, unseal: async () => { throw new Error('secret-unseal-detail-XYZ') } }
      expect(await loadVersionedSyncState(a, 'src-1', badSeal)).toEqual(emptyVersionedSyncState())
      expect(warn).toHaveBeenCalledTimes(1)
      const msg = warn.mock.calls.map((c) => c.map(String).join(' ')).join('\n')
      expect(msg).toContain('src-1')
      expect(msg).toContain('Error')
      expect(msg).not.toContain('c2VjcmV0LWNpcGhlcg')
      expect(msg).not.toContain('secret-unseal-detail-XYZ')
      warn.mockClear()
      await a.set(VERSIONED_SYNC_STATE_KEY, JSON.stringify({ 'src-2': null }))
      expect(await loadVersionedSyncState(a, 'src-2')).toEqual(emptyVersionedSyncState())
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]![0])).toContain('src-2')
      // save 读取旧包 unseal 失败同样告警（不泄漏原始错误消息）
      warn.mockClear()
      await saveVersionedSyncState(a, 'src-3', makeState(), badSeal)
      expect(warn).toHaveBeenCalledTimes(1)
      const saveMsg = String(warn.mock.calls[0]![0])
      expect(saveMsg).toContain('src-3')
      expect(saveMsg).not.toContain('secret-unseal-detail-XYZ')
    } finally {
      warn.mockRestore()
    }
  })

  it('单源形状非法回落空状态且不影响同包其它源', async () => {
    const adapter = createMemoryStorage()
    const good = makeState()
    const badStates: unknown[] = [
      null,
      [],
      'garbage',
      42,
      { ...good, format: 2 },
      { ...good, format: '1' },
      { ...good, localHead: '' },
      { ...good, localHead: 5 },
      { ...good, headDoc: { format: 1 } },
      // localHead 与 headDoc 不一致视为损坏状态
      { ...good, localHead: 'r2' },
      { ...good, headDoc: null },
      { ...good, localHead: null },
      { ...good, workingMeta: null },
      { ...good, workingMeta: { tombstones: 'x', conflicts: [], stamps: { entries: {}, tags: {} } } },
      { ...good, workingMeta: { tombstones: [], conflicts: [], stamps: null } },
      { ...good, legacyImportedHash: 7 },
      { ...good, pendingPublish: 'yes' },
      { ...good, pendingApplyDoc: { format: 1 } },
      { ...good, pendingApplyDoc: makeDoc({ id: 'p1' }) }, // 缺基线 hash 成对校验
      { ...good, pendingApplyBaseHash: 'hash-only' },
      { ...good, pendingApplyDoc: makeDoc({ id: 'p1' }), pendingApplyBaseHash: '' },
      { ...good, pendingApplyLegacyHash: 7 },
      { ...good, gcUndecodableSeen: 'x' },
      { ...good, gcUndecodableSeen: [''] },
      { ...good, gcUndecodableSeen: [7] },
    ]
    const bag: Record<string, unknown> = { good }
    badStates.forEach((s, i) => {
      bag[`bad${i}`] = s
    })
    await adapter.set(VERSIONED_SYNC_STATE_KEY, JSON.stringify(bag))
    expect(await loadVersionedSyncState(adapter, 'good')).toEqual(good)
    for (let i = 0; i < badStates.length; i++) {
      expect(await loadVersionedSyncState(adapter, `bad${i}`)).toEqual(emptyVersionedSyncState())
    }
  })

  it('localHead 与 headDoc 不一致（单向/双向错配）按损坏状态回落空状态', async () => {
    const adapter = createMemoryStorage()
    const doc = makeDoc({ id: 'r1' })
    await adapter.set(
      VERSIONED_SYNC_STATE_KEY,
      JSON.stringify({
        a: makeState({ localHead: 'r2', headDoc: doc }),
        b: makeState({ localHead: null, headDoc: doc }),
        c: makeState({ localHead: 'r1', headDoc: null }),
      }),
    )
    expect(await loadVersionedSyncState(adapter, 'a')).toEqual(emptyVersionedSyncState())
    expect(await loadVersionedSyncState(adapter, 'b')).toEqual(emptyVersionedSyncState())
    expect(await loadVersionedSyncState(adapter, 'c')).toEqual(emptyVersionedSyncState())
  })

  it('save 保留其它源（含非法条目），仅替换当前源', async () => {
    const adapter = createMemoryStorage()
    const sA = makeState()
    await adapter.set(
      VERSIONED_SYNC_STATE_KEY,
      JSON.stringify({ sA, broken: 'garbage' }),
    )
    const sB = makeState({ localHead: null, headDoc: null })
    await saveVersionedSyncState(adapter, 'sB', sB)
    expect(await loadVersionedSyncState(adapter, 'sA')).toEqual(sA)
    expect(await loadVersionedSyncState(adapter, 'sB')).toEqual(sB)
    expect(await loadVersionedSyncState(adapter, 'broken')).toEqual(emptyVersionedSyncState())
  })

  it('save 时旧包损坏/非对象/unseal 失败/get 抛错 → 从空重建并写入当前源', async () => {
    const plain = createMemoryStorage()
    const s9 = makeState({ localHead: 'r9', headDoc: makeDoc({ id: 'r9' }) })
    for (const raw of ['{corrupted', '[]']) {
      await plain.set(VERSIONED_SYNC_STATE_KEY, raw)
      await saveVersionedSyncState(plain, 's1', s9)
      expect(await loadVersionedSyncState(plain, 's1')).toEqual(s9)
    }

    const { seal } = makeSeal()
    const sealed = createMemoryStorage()
    await sealed.set(VERSIONED_SYNC_STATE_KEY, 'ENC[old]')
    const badSeal = { ...seal, unseal: async () => { throw new Error('no') } }
    const s2 = makeState({ localHead: 'r2', headDoc: makeDoc({ id: 'r2' }) })
    await saveVersionedSyncState(sealed, 's2', s2, badSeal)
    // 保存时用正常 seal 无法解开旧 raw 会被重置，再写密文；此处仅验证写入成功且可解
    const { seal: seal2 } = makeSeal()
    await saveVersionedSyncState(sealed, 's3', s2, seal2)
    expect(await loadVersionedSyncState(sealed, 's3', seal2)).toEqual(s2)

    const s4 = makeState({ localHead: 'r4', headDoc: makeDoc({ id: 'r4' }) })
    let stored: string | null = null
    const io = {
      get: async () => {
        throw new Error('io')
      },
      set: async (key: string, value: string) => {
        if (key === VERSIONED_SYNC_STATE_KEY) stored = value
      },
      delete: async () => undefined,
    }
    await saveVersionedSyncState(io, 's4', s4)
    expect(JSON.parse(stored as unknown as string)).toEqual({ s4 })
  })

  it('pendingApplyDoc：旧状态缺省 null；待应用文档/基线 hash/legacy hash 往返保留并归一化', async () => {
    const adapter = createMemoryStorage()
    const pendingDoc = makeDoc({ id: 'p1', parents: ['r1'], generation: 2, logicalTime: 4 })
    const legacy = { ...makeState() } as unknown as Record<string, unknown>
    delete legacy.pendingApplyDoc
    delete legacy.pendingApplyBaseHash
    delete legacy.pendingApplyLegacyHash
    await adapter.set(VERSIONED_SYNC_STATE_KEY, JSON.stringify({
      legacy,
      pending: makeState({
        pendingApplyDoc: pendingDoc,
        pendingApplyBaseHash: 'base-hash-1',
        pendingApplyLegacyHash: 'legacy-hash-1',
      }),
      oldHeadApplied: { ...makeState(), headApplied: false },
    }))
    const legacyLoaded = await loadVersionedSyncState(adapter, 'legacy')
    expect(legacyLoaded.pendingApplyDoc).toBeNull()
    expect(legacyLoaded.pendingApplyBaseHash).toBeNull()
    expect(legacyLoaded.pendingApplyLegacyHash).toBeNull()
    // 未知旧字段（headApplied）被忽略，缺省 pendingApply 字段为 null
    expect((await loadVersionedSyncState(adapter, 'oldHeadApplied')).pendingApplyDoc).toBeNull()
    const pending = await loadVersionedSyncState(adapter, 'pending')
    expect(pending.pendingApplyDoc).toEqual(pendingDoc)
    expect(pending.pendingApplyBaseHash).toBe('base-hash-1')
    expect(pending.pendingApplyLegacyHash).toBe('legacy-hash-1')
    await saveVersionedSyncState(adapter, 'pending', pending)
    expect(await loadVersionedSyncState(adapter, 'pending')).toEqual(pending)
    // 待应用文档无 legacy 目标 hash 允许（null）
    const noLegacy = makeState({ pendingApplyDoc: pendingDoc, pendingApplyBaseHash: 'h' })
    await saveVersionedSyncState(adapter, 'noLegacy', noLegacy)
    expect((await loadVersionedSyncState(adapter, 'noLegacy')).pendingApplyLegacyHash).toBeNull()
  })

  it('gcUndecodableSeen：旧状态缺省为空数组；去重排序往返；非法形状拒绝', async () => {
    const adapter = createMemoryStorage()
    const legacy = { ...makeState() } as unknown as Record<string, unknown>
    delete legacy.gcUndecodableSeen
    await adapter.set(VERSIONED_SYNC_STATE_KEY, JSON.stringify({
      legacy,
      seen: makeState({ gcUndecodableSeen: ['b', 'a', 'b'] }),
    }))
    expect((await loadVersionedSyncState(adapter, 'legacy')).gcUndecodableSeen).toEqual([])
    const seen = await loadVersionedSyncState(adapter, 'seen')
    expect(seen.gcUndecodableSeen).toEqual(['a', 'b'])
    await saveVersionedSyncState(adapter, 'seen', seen)
    expect((await loadVersionedSyncState(adapter, 'seen')).gcUndecodableSeen).toEqual(['a', 'b'])
  })

  it('save 含 headDoc/workingMeta 深结构往返后保持内容一致', async () => {
    const adapter = createMemoryStorage()
    const state = makeState({
      workingMeta: {
        tombstones: [{ kind: 'entry', id: 'gone', stamp: st(2, 'dev-a') }],
        conflicts: [],
        stamps: makeDoc().stamps,
      },
      pendingPublish: true,
    })
    const input = clone(state)
    await saveVersionedSyncState(adapter, 'deep', state)
    expect(await loadVersionedSyncState(adapter, 'deep')).toEqual(input)
  })
})
