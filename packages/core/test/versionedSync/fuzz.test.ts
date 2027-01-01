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
  type FuzzFault,
  type FuzzFaultStat,
  type FuzzOp,
  type FuzzPlanStep,
  type FuzzRecord,
  type FuzzRunResult,
} from './helpers/fuzzDriver'

const FULL_FUZZ = process.env.FULL_FUZZ === '1'
// 默认集：基础 20 种子 + 评审 FULL_FUZZ=1 暴露的 4 个 INV-1 假阳性回归种子（26/39/58/82）
const REGRESSION_SEEDS = [26, 39, 58, 82]
const DEFAULT_SEEDS = [...Array.from({ length: 20 }, (_, i) => i + 1), ...REGRESSION_SEEDS]
const SEEDS = FULL_FUZZ ? Array.from({ length: 100 }, (_, i) => i + 1) : DEFAULT_SEEDS
const FAULT_TYPES: FuzzFault['type'][] = [
  'putStatus',
  'afterCommit',
  'crash',
  'listStatus',
  'getStatus',
  'deleteStatus',
  'delayList',
  'hideRef',
]
/** 随机种子（默认集）各步故障命中统计，供 M3 故障覆盖下限断言汇总。 */
const seedFaultStats: FuzzFaultStat[] = []
let seedRuns = 0

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Q-01..Q-04 固定种子随机化收敛与全局不变量（INV-1..INV-12）', () => {
  for (const seed of SEEDS) {
    it(`seed=${seed} 随机编辑/同步顺序/故障/清理后收敛且不变量全过`, { timeout: 90_000 }, async () => {
      // 故障注入会由 WebDAV 适配器输出预期错误日志；静默以保持测试输出可读（断言仍通过抛错/不变量把关）
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const { result } = await runFuzzSeed(seed)
      seedFaultStats.push(...result.faultStats)
      seedRuns += 1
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

describe('M3 故障命中覆盖统计与下限断言', () => {
  const revId = 'fz-e0'

  function writeListGetFaultRecord(): FuzzRecord {
    const ops: FuzzOp[] = [
      {
        id: 'fc-o0', peer: 0, kind: 'add-entry', targetId: revId,
        fields: { issuer: 'SENT-fc-issuer', label: 'SENT-fc-label', secret: 'SENT-fc-secret', note: 'SENT-fc-note' },
      },
      { id: 'fc-o1', peer: 0, kind: 'edit-field', targetId: revId, fields: { note: 'SENT-fc-edit1' } },
      { id: 'fc-o2', peer: 0, kind: 'edit-field', targetId: revId, fields: { note: 'SENT-fc-edit2' } },
      { id: 'fc-o3', peer: 0, kind: 'edit-field', targetId: revId, fields: { note: 'SENT-fc-edit3' } },
    ]
    const plan: FuzzPlanStep[] = [
      { kind: 'op', opId: 'fc-o0' },
      { kind: 'sync', peers: [0], concurrent: false }, // 1 upload root
      { kind: 'sync', peers: [1], concurrent: false }, // 2 download
      { kind: 'op', opId: 'fc-o1' },
      { kind: 'sync', peers: [0], concurrent: false }, // 4 putStatus revision
      { kind: 'sync', peers: [0], concurrent: false }, // 5 afterCommit revision
      { kind: 'sync', peers: [0], concurrent: false }, // 6 crash ref
      { kind: 'sync', peers: [0], concurrent: false }, // 7 putStatus ref
      { kind: 'sync', peers: [0], concurrent: false }, // 8 healthy upload
      { kind: 'op', opId: 'fc-o2' },
      { kind: 'sync', peers: [0], concurrent: false }, // 10 afterCommit ref
      { kind: 'sync', peers: [0], concurrent: false }, // 11 healthy complete
      { kind: 'sync', peers: [1], concurrent: false }, // 12 listStatus
      { kind: 'sync', peers: [1], concurrent: false }, // 13 delayList
      { kind: 'sync', peers: [1], concurrent: false }, // 14 hideRef
      { kind: 'op', opId: 'fc-o3' },
      { kind: 'sync', peers: [0], concurrent: false }, // 16 healthy upload
      { kind: 'sync', peers: [1], concurrent: false }, // 17 getStatus
      { kind: 'sync', peers: [1], concurrent: false }, // 18 healthy catch-up
    ]
    const faults: FuzzFault[] = [
      { at: 4, type: 'putStatus', target: 'revision', status: 500, peer: 0 },
      { at: 5, type: 'afterCommit', target: 'revision', status: 500, peer: 0 },
      { at: 6, type: 'crash', target: 'ref', status: 500, peer: 0 },
      { at: 7, type: 'putStatus', target: 'ref', status: 500, peer: 0 },
      { at: 10, type: 'afterCommit', target: 'ref', status: 500, peer: 0 },
      { at: 12, type: 'listStatus', status: 500, peer: 1 },
      { at: 13, type: 'delayList', ms: 5, peer: 1 },
      { at: 14, type: 'hideRef', peer: 1 },
      { at: 17, type: 'getStatus', status: 500, peer: 1 },
    ]
    return { seed: 9101, peerCount: 2, ops, plan, faults }
  }

  function deleteFaultRecord(): FuzzRecord {
    const ops: FuzzOp[] = [
      {
        id: 'fd-o0', peer: 0, kind: 'add-entry', targetId: revId,
        fields: { issuer: 'SENT-fd-issuer', label: 'SENT-fd-label', secret: 'SENT-fd-secret', note: 'SENT-fd-note' },
      },
      { id: 'fd-o1', peer: 0, kind: 'edit-field', targetId: revId, fields: { note: 'SENT-fd-edit1' } },
      { id: 'fd-o2', peer: 0, kind: 'edit-field', targetId: revId, fields: { note: 'SENT-fd-edit2' } },
    ]
    const plan: FuzzPlanStep[] = [
      { kind: 'op', opId: 'fd-o0' },
      { kind: 'sync', peers: [0], concurrent: false }, // 1 root gen1
      { kind: 'op', opId: 'fd-o1' },
      { kind: 'sync', peers: [0], concurrent: false }, // 3 gen2
      { kind: 'op', opId: 'fd-o2' },
      { kind: 'sync', peers: [0], concurrent: false }, // 5 gen3
      { kind: 'sync', peers: [0], concurrent: false, historyWindow: 1 }, // 6 deleteStatus（GC DELETE 命中）
      { kind: 'sync', peers: [0], concurrent: false, historyWindow: 1 }, // 7 清理完成
    ]
    const faults: FuzzFault[] = [{ at: 6, type: 'deleteStatus', status: 500, peer: 0 }]
    return { seed: 9102, peerCount: 1, ops, plan, faults }
  }

  function aggregate(results: FuzzRunResult[]): Map<FuzzFault['type'], { planned: number; hit: number }> {
    const map = new Map<FuzzFault['type'], { planned: number; hit: number }>()
    for (const r of results) {
      for (const st of r.faultStats) {
        const cur = map.get(st.type) ?? { planned: 0, hit: 0 }
        cur.planned += 1
        if (st.hit) cur.hit += 1
        map.set(st.type, cur)
      }
    }
    return map
  }

  it('受控记录确保 8 类故障全部真实命中（含 5xx/afterCommit/crash/list/get/delete/delay/hideRef）', { timeout: 120_000 }, async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const results = [await runFuzzRecord(writeListGetFaultRecord()), await runFuzzRecord(deleteFaultRecord())]
    const stats = aggregate(results)
    for (const type of FAULT_TYPES) {
      const entry = stats.get(type)
      expect(entry, `故障类型 ${type} 未被执行/未命中`).toBeDefined()
      expect(entry!.planned, `故障类型 ${type} 计划次数`).toBeGreaterThanOrEqual(1)
      expect(entry!.hit, `故障类型 ${type} 真实命中次数`).toBe(entry!.planned)
    }
    // 随机种子集：统计故障命中率下限（避免计划大量空转）。仅当同一进程已运行种子用例时断言
    // （-t 单独过滤本用例时不依赖模块态）；完整套件中默认集 ≥20 种子 / FULL_FUZZ=1 为 100 种子。
    if (seedRuns > 0) {
      if (!FULL_FUZZ) expect(seedRuns).toBeGreaterThanOrEqual(DEFAULT_SEEDS.length)
      const randomStats = aggregate([{ faultStats: seedFaultStats } as FuzzRunResult])
      let planned = 0
      let hit = 0
      for (const v of randomStats.values()) { planned += v.planned; hit += v.hit }
      expect(planned, '随机种子应包含故障计划').toBeGreaterThan(0)
      expect(hit, `随机故障命中率过低：${hit}/${planned}`).toBeGreaterThanOrEqual(Math.floor(planned * 0.5))
    }
  })
})
