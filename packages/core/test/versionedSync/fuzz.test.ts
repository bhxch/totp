// packages/core/test/versionedSync/fuzz.test.ts
// Task 16：Q-01..Q-06 随机化收敛（固定种子；默认 20 种子，FULL_FUZZ=1 时 100 种子）。
// 运行时长说明：每种子 ~4-6 轮随机同步 + 排空；fast KDF 档，默认 20 种子在普通机器约十余秒；
// FULL_FUZZ=1 的 100 种子约 1 分钟量级（CI 可选慢任务）。失败时错误信息含完整可复现记录。
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  generateFuzzRecord,
  runFuzzRecord,
  runFuzzSeed,
  shrinkFuzzRecord,
  withPlan,
  type FuzzOp,
  type FuzzPlanStep,
  type FuzzRecord,
} from './helpers/fuzzDriver'

const FULL_FUZZ = process.env.FULL_FUZZ === '1'
const DEFAULT_SEEDS = Array.from({ length: 20 }, (_, i) => i + 1)
const SEEDS = FULL_FUZZ ? Array.from({ length: 100 }, (_, i) => i + 1) : DEFAULT_SEEDS

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Q-01..Q-04 固定种子随机化收敛与全局不变量（INV-1..INV-12）', () => {
  for (const seed of SEEDS) {
    it(`seed=${seed} 随机编辑/同步顺序/故障/清理后收敛且不变量全过`, { timeout: 90_000 }, async () => {
      // 故障注入会由 WebDAV 适配器输出预期错误日志；静默以保持测试输出可读（断言仍通过抛错/不变量把关）
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const { result } = await runFuzzSeed(seed)
      // 每颗种子必须至少执行过账本操作（否则随机计划退化为空转）
      expect(result.ledger.length).toBeGreaterThan(0)
      expect(result.final.heads.every((h) => h === result.final.head)).toBe(true)
    })
  }
})

describe('Q-05 失败记录可复现与贪心缩减', () => {
  it('同一记录重放两次得到一致的最终收敛状态/修订数/账本', { timeout: 60_000 }, async () => {
    const record = generateFuzzRecord(4242, { opCount: 5, stageCount: 3, faultBudget: 1 })
    const r1 = await runFuzzRecord(record)
    const r2 = await runFuzzRecord(record)
    expect(r2.final).toEqual(r1.final)
    expect(r2.revisionCount).toBe(r1.revisionCount)
    expect(r2.ledger).toEqual(r1.ledger)
  })

  it('缩减器贪心删除无关 op 与 fault，并重映射故障在 plan 中的位置', async () => {
    const record: FuzzRecord = {
      seed: 99,
      peerCount: 3,
      ops: [
        {
          id: 'o1',
          peer: 0,
          kind: 'add-entry',
          targetId: 'fz-e0',
          fields: { issuer: 'SENT-x-i', label: 'SENT-x-l', secret: 'SENT-x-s', note: 'SENT-x-n' },
        },
        { id: 'o2', peer: 1, kind: 'delete-entry', targetId: 'fz-e1' },
        { id: 'o3', peer: 2, kind: 'edit-field', targetId: 'fz-e2', fields: { note: 'SENT-y' } },
      ],
      plan: [
        { kind: 'op', opId: 'o1' },
        { kind: 'op', opId: 'o2' },
        { kind: 'sync', peers: [0, 1, 2], concurrent: false },
        { kind: 'op', opId: 'o3' },
        { kind: 'sync', peers: [0, 1, 2], concurrent: false },
      ],
      faults: [
        { at: 2, type: 'putStatus', target: 'revision', status: 500, peer: 0 },
        { at: 4, type: 'listStatus', status: 500, peer: 2 },
      ],
    }
    // 合成失败谓词：必须同时保留 delete-entry(fz-e1) 与至少一个故障
    const fails = async (c: FuzzRecord): Promise<boolean> =>
      c.ops.some((o) => o.targetId === 'fz-e1' && o.kind === 'delete-entry') && c.faults.length > 0
    const shrunk = await shrinkFuzzRecord(record, fails)
    expect(shrunk.ops.map((o) => o.id)).toEqual(['o2'])
    expect(shrunk.faults).toHaveLength(1)
    expect(shrunk.faults[0]).toMatchObject({ type: 'putStatus', target: 'revision', peer: 0 })
    // 删除 o1 后原 at=2 的 sync 步骤前移到 plan 下标 1（故障位置须同步重映射）
    const syncIdx = shrunk.plan.findIndex((s) => s.kind === 'sync')
    expect(syncIdx).toBe(1)
    expect(shrunk.faults[0]!.at).toBe(syncIdx)
    expect(await fails(shrunk)).toBe(true)
    // 再删剩余故障/op 后谓词应不再成立（说明缩减到了最小充分子集）
    expect(await fails({ ...shrunk, faults: [] })).toBe(false)
    expect(await fails({ ...shrunk, ops: [] })).toBe(false)
  })
})

describe('Q-06 同一操作集不同同步顺序：最终规范化结果与冲突 id 等价', () => {
  // 基线（peer0 建档后全员同步到同一基线）→ 三端离线各自编辑（含字段冲突/标签冲突/新增）→ 不同顺序排空
  const baselineOps: FuzzOp[] = [
    {
      id: 'q6-base-entry', peer: 0, kind: 'add-entry', targetId: 'fz-e0',
      fields: { issuer: 'SENT-q6-base-i', label: 'SENT-q6-base-l', secret: 'SENT-q6-base-s', note: 'SENT-q6-base-n' },
    },
    { id: 'q6-base-tag', peer: 0, kind: 'add-tag', targetId: 'fz-t0', fields: { name: 'SENT-q6-base-tag' } },
  ]
  const editOps: FuzzOp[] = [
    { id: 'q6-o1', peer: 0, kind: 'edit-field', targetId: 'fz-e0', fields: { note: 'SENT-q6-a-note' } },
    { id: 'q6-o2', peer: 0, kind: 'edit-field', targetId: 'fz-e0', fields: { issuer: 'SENT-q6-a-issuer' } },
    { id: 'q6-o3', peer: 0, kind: 'rename-tag', targetId: 'fz-t0', fields: { name: 'SENT-q6-t0-a' } },
    { id: 'q6-o4', peer: 1, kind: 'edit-field', targetId: 'fz-e0', fields: { note: 'SENT-q6-b-note' } },
    { id: 'q6-o5', peer: 1, kind: 'edit-field', targetId: 'fz-e0', fields: { label: 'SENT-q6-b-label' } },
    { id: 'q6-o6', peer: 1, kind: 'rename-tag', targetId: 'fz-t0', fields: { name: 'SENT-q6-t0-b' } },
    { id: 'q6-o7', peer: 2, kind: 'edit-tagIds', targetId: 'fz-e0', tagId: 'fz-t0', tagIdsMode: 'add' },
    {
      id: 'q6-o8', peer: 2, kind: 'add-entry', targetId: 'fz-e1',
      fields: { issuer: 'SENT-q6-c-i', label: 'SENT-q6-c-l', secret: 'SENT-q6-c-s', note: 'SENT-q6-c-n' },
    },
  ]
  const ops: FuzzOp[] = [...baselineOps, ...editOps]

  function makeRecord(orders: number[][], seed = 600): FuzzRecord {
    const plan: FuzzPlanStep[] = [
      ...baselineOps.map((o) => ({ kind: 'op' as const, opId: o.id })),
      // 基线同步到全部实例（顺序 [0,1,2] 一轮即全员基线一致）
      { kind: 'sync', peers: [0, 1, 2], concurrent: false },
      ...editOps.map((o) => ({ kind: 'op' as const, opId: o.id })),
      ...orders.map((peers) => ({ kind: 'sync' as const, peers, concurrent: false })),
    ]
    const base: FuzzRecord = { seed, peerCount: 3, ops, plan: [], faults: [] }
    return withPlan(base, plan, [])
  }

  it('顺序 A→B→C / C→B→A / B→C→A 排空后 vault/meta（含墓碑/stamps/冲突集合与 id）逐字一致', { timeout: 90_000 }, async () => {
    const r1 = await runFuzzRecord(makeRecord([[0, 1, 2], [2, 1, 0]]))
    const r2 = await runFuzzRecord(makeRecord([[2, 1, 0], [0, 1, 2]]))
    const r3 = await runFuzzRecord(makeRecord([[1, 2, 0], [0, 2, 1]]))
    expect(r2.final.vault, '顺序 C→B→A 与 A→B→C vault 不一致').toBe(r1.final.vault)
    expect(r2.final.meta, '顺序 C→B→A 与 A→B→C meta 不一致').toBe(r1.final.meta)
    expect(r3.final.vault, '顺序 B→C→A 与 A→B→C vault 不一致').toBe(r1.final.vault)
    expect(r3.final.meta, '顺序 B→C→A 与 A→B→C meta 不一致').toBe(r1.final.meta)
    // 冲突 id 集合相同（meta 已含完整冲突记录，再显式断言确有字段/标签冲突且 id 一致）
    const conflictsOf = (meta: string): string[] =>
      (JSON.parse(meta) as { conflicts: Array<{ id: string }> }).conflicts.map((c) => c.id).sort()
    expect(conflictsOf(r1.final.meta).length).toBeGreaterThan(0)
    expect(conflictsOf(r2.final.meta)).toEqual(conflictsOf(r1.final.meta))
    expect(conflictsOf(r3.final.meta)).toEqual(conflictsOf(r1.final.meta))
  })
})
