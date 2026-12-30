// packages/core/test/versionedSync/gc.test.ts
// Task 5：历史清理选择 selectGarbageRevisions（A-12 / P-02 selection）
import { describe, expect, it } from 'vitest'
import type { RevisionDoc } from '../../src/sync/versioned/types'
import { snapshotFromVault } from '../../src/sync/versioned/stamps'
import { RevisionGraph } from '../../src/sync/versioned/dag'
import { selectGarbageRevisions } from '../../src/sync/versioned/gc'
import { deepFreeze, st, vault } from './helpers/task3Fixtures'

function makeDoc(id: string, parents: string[] = []): RevisionDoc {
  const snap = snapshotFromVault(vault([], [], 1000), st(1, 'dev-a'))
  return {
    format: 1,
    id,
    parents,
    deviceId: 'dev-a',
    generation: 1,
    logicalTime: 1,
    createdAt: 1000,
    vault: snap.vault,
    tombstones: snap.tombstones,
    conflicts: snap.conflicts,
    stamps: snap.stamps,
  }
}

function numberedIds(count: number, prefix = 'n'): string[] {
  const width = String(count - 1).length
  return Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(width, '0')}`)
}

function numberedChain(count: number, prefix = 'n'): RevisionDoc[] {
  const ids = numberedIds(count, prefix)
  return ids.map((id, i) => makeDoc(id, i === 0 ? [] : [ids[i - 1]!]))
}

describe('selectGarbageRevisions 窗口与可达性', () => {
  it('window=0 只保留当前头（含重复头），其余可达/孤儿/分支全部回收且排序确定', () => {
    const docs = [
      ...numberedChain(6),
      makeDoc('orphan', ['n2']),
      makeDoc('branch', ['n1']),
    ]
    const graph = new RevisionGraph(docs)
    expect(selectGarbageRevisions(graph, ['n5', 'n5'], 0)).toEqual([
      'branch', 'n0', 'n1', 'n2', 'n3', 'n4', 'orphan',
    ])
    // window=0 时只保留 n5
    expect(selectGarbageRevisions(graph, ['n5'], 0)).toEqual([
      'branch', 'n0', 'n1', 'n2', 'n3', 'n4', 'orphan',
    ])
  })

  it('负窗口按 0 处理；小数窗口向下取整', () => {
    const graph = new RevisionGraph(numberedChain(6))
    expect(selectGarbageRevisions(graph, ['n5'], -7)).toEqual(
      selectGarbageRevisions(graph, ['n5'], 0),
    )
    expect(selectGarbageRevisions(graph, ['n5'], -0.5)).toEqual(['n0', 'n1', 'n2', 'n3', 'n4'])
    expect(selectGarbageRevisions(graph, ['n5'], 1.9)).toEqual(
      selectGarbageRevisions(graph, ['n5'], 1),
    )
    expect(selectGarbageRevisions(graph, ['n5'], 1)).toEqual(['n0', 'n1', 'n2', 'n3'])
  })

  it('线性链保留头起 historyWindow 代内节点，窗口边界精确', () => {
    const graph = new RevisionGraph(numberedChain(10))
    expect(selectGarbageRevisions(graph, ['n9'], 3)).toEqual([
      'n0', 'n1', 'n2', 'n3', 'n4', 'n5',
    ])
    // 窗口大于链长：全部保留，frontier 提前耗尽
    expect(selectGarbageRevisions(graph, ['n9'], 100)).toEqual([])
  })

  it('多个当前头取窗口并集；窗口之间间隙的旧节点可回收；头之后的子节点不在保留方向', () => {
    const graph = new RevisionGraph(numberedChain(10))
    // n9 窗口 2 保留 n7..n9；n5 窗口 2 保留 n3..n5；n6 不在任一头窗口内
    expect(selectGarbageRevisions(graph, ['n5', 'n9'], 2)).toEqual(['n0', 'n1', 'n2', 'n6'])

    // 头在链中间：只沿父链回溯，后代需自为头/被其他头覆盖，否则回收
    expect(selectGarbageRevisions(graph, ['n3'], 10)).toEqual(['n4', 'n5', 'n6', 'n7', 'n8', 'n9'])
  })

  it('多分支/祖先共享与不可达孤儿/旧分支：仅保留当前头窗口内可达节点', () => {
    const graph = new RevisionGraph([
      makeDoc('r0'),
      makeDoc('a1', ['r0']),
      makeDoc('a2', ['a1']),
      makeDoc('b1', ['r0']),
      makeDoc('b2', ['b1']),
      makeDoc('orph', ['a1']),
      makeDoc('old'),
    ])
    expect(selectGarbageRevisions(graph, ['a2', 'b2'], 1)).toEqual(['old', 'orph', 'r0'])
    expect(selectGarbageRevisions(graph, ['a2', 'b2'], 2)).toEqual(['old', 'orph'])
  })

  it('缺失 ref 头与缺失父节点被忽略：不抛错、不误保留', () => {
    const graph = new RevisionGraph([
      makeDoc('n0'),
      makeDoc('n1', ['n0']),
      makeDoc('n2', ['n1', 'ghost']),
      makeDoc('n3', ['n2']),
      makeDoc('x'),
    ])
    expect(selectGarbageRevisions(graph, ['n3', 'ghost', 'n2'], 1)).toEqual(['n0', 'x'])
    expect(selectGarbageRevisions(graph, ['ghost'], 5)).toEqual(['n0', 'n1', 'n2', 'n3', 'x'])
    expect(selectGarbageRevisions(graph, [], 5)).toEqual(['n0', 'n1', 'n2', 'n3', 'x'])
  })

  it('菱形多路径按最短深度保留（不同父序结果一致）', () => {
    const build = (hParents: string[]): RevisionGraph =>
      new RevisionGraph([
        makeDoc('h', hParents),
        makeDoc('a', ['c']),
        makeDoc('b', ['d']),
        makeDoc('d', ['e']),
        makeDoc('e', ['c']),
        makeDoc('c', ['root']),
        makeDoc('root'),
      ])
    // h -> a -> c 深度 2；h -> b -> d -> e -> c 深度 4
    expect(selectGarbageRevisions(build(['b', 'a']), ['h'], 2)).toEqual(['e', 'root'])
    expect(selectGarbageRevisions(build(['a', 'b']), ['h'], 2)).toEqual(['e', 'root'])
    expect(selectGarbageRevisions(build(['b', 'a']), ['h'], 3)).toEqual([])
    expect(selectGarbageRevisions(build(['b', 'a']), ['h'], 1)).toEqual([
      'c', 'd', 'e', 'root',
    ])
  })

  it('自父/互父环有界终止；不可达环被回收', () => {
    const graph = new RevisionGraph([
      makeDoc('s', ['s']),
      makeDoc('h', ['a']),
      makeDoc('a', ['b']),
      makeDoc('b', ['a']),
      makeDoc('c1', ['c2']),
      makeDoc('c2', ['c1']),
    ])
    expect(selectGarbageRevisions(graph, ['h', 's'], 0)).toEqual(['a', 'b', 'c1', 'c2'])
    expect(selectGarbageRevisions(graph, ['h', 's'], 1)).toEqual(['b', 'c1', 'c2'])
    expect(selectGarbageRevisions(graph, ['h', 's'], 10)).toEqual(['c1', 'c2'])
  })

  it('重复父 id（G-11）：遍历去重，窗口边界与清理结果不变', () => {
    const graph = new RevisionGraph([
      makeDoc('n0'),
      makeDoc('n1', ['n0', 'n0']),
      makeDoc('n2', ['n1', 'n1']),
      makeDoc('n3', ['n2', 'n2']),
      makeDoc('n4', ['n3', 'n3']),
    ])
    expect(selectGarbageRevisions(graph, ['n4'], 1)).toEqual(['n0', 'n1', 'n2'])
    expect(selectGarbageRevisions(graph, ['n4'], 2)).toEqual(['n0', 'n1'])
    expect(selectGarbageRevisions(graph, ['n4'], 3)).toEqual(['n0'])
    expect(selectGarbageRevisions(graph, ['n4'], 4)).toEqual([])
  })

  it('超长链（5000）迭代遍历不栈溢出，窗口 64 保留 65 个节点', () => {
    const count = 5000
    const ids = numberedIds(count)
    const graph = new RevisionGraph(numberedChain(count))
    const result = selectGarbageRevisions(graph, [ids[count - 1]!], 64)
    expect(result).toEqual(ids.slice(0, count - 65))
    expect(result.length).toBe(count - 65)
  })
})

describe('selectGarbageRevisions P-02 场景与不变性', () => {
  it('P-02：70 代历史 + 多当前头，按窗口清理；清理后重建图再选为空（幂等）', () => {
    const count = 70
    const ids = numberedIds(count)
    const docs = [
      ...numberedChain(count),
      makeDoc('br1', [ids[count - 1]!]),
      makeDoc('br2', ['br1']),
    ]
    const graph = new RevisionGraph(docs)
    const heads = ['br2', ids[count - 1]!]
    const window = 64
    const garbage = selectGarbageRevisions(graph, heads, window)
    expect(garbage).toEqual(['n00', 'n01', 'n02', 'n03', 'n04'])

    const garbageSet = new Set(garbage)
    const remaining = docs.filter((d) => !garbageSet.has(d.id))
    const rebuilt = new RevisionGraph(remaining)
    expect(selectGarbageRevisions(rebuilt, heads, window)).toEqual([])
    // 当前头与窗口内可达修订全部保留
    for (const head of heads) expect(garbageSet.has(head)).toBe(false)
    for (const id of ids.slice(5)) expect(garbageSet.has(id)).toBe(false)
  })

  it('插入顺序无关、重复调用结果稳定、不修改冻结输入与图结构', () => {
    const docs = deepFreeze([
      ...numberedChain(8),
      makeDoc('orph', ['n1']),
    ])
    const forward = new RevisionGraph(docs)
    const backward = new RevisionGraph([...docs].reverse())
    const heads = deepFreeze(['n7', 'n2', 'ghost'])
    const first = selectGarbageRevisions(forward, heads, 2)
    const second = selectGarbageRevisions(backward, heads, 2)
    expect(first).toEqual(['n3', 'n4', 'orph'])
    expect(second).toEqual(first)
    expect(heads).toEqual(['n7', 'n2', 'ghost'])

    // 返回值独立副本，外部修改不影响后续调用
    first.push('mutated')
    expect(selectGarbageRevisions(forward, heads, 2)).toEqual(['n3', 'n4', 'orph'])
    expect(forward.ids()).toEqual([...forward.ids()].sort())
  })
})
