// packages/core/test/versionedSync/dag.test.ts
// Task 5：修订 DAG、祖先/merge base 与多 LCA 虚拟基合成（A-12 / G-05 基础）
import { describe, expect, it } from 'vitest'
import { canonicalJson } from '../../src/cloud/canonical'
import type { OtpEntry, Tag } from '../../src/model'
import type { RevisionDoc, Stamp, SyncSnapshot } from '../../src/sync/versioned/types'
import { snapshotFromVault } from '../../src/sync/versioned/stamps'
import { docToSnapshot, mergeState } from '../../src/sync/versioned/mergeState'
import { RevisionGraph, synthesizeBaseSnapshot } from '../../src/sync/versioned/dag'
import { deepFreeze, entry, st, tag, vault } from './helpers/task3Fixtures'

interface DocOpts {
  entries?: OtpEntry[]
  tags?: Tag[]
  stamp?: Stamp
}

function makeDoc(id: string, parents: string[] = [], opts: DocOpts = {}): RevisionDoc {
  const stamp = opts.stamp ?? st(1, 'dev-a')
  const snap = snapshotFromVault(vault(opts.entries ?? [], opts.tags ?? [], 1000), stamp)
  return {
    format: 1,
    id,
    parents,
    deviceId: stamp.deviceId,
    generation: 1,
    logicalTime: stamp.logicalTime,
    createdAt: 1000,
    vault: snap.vault,
    tombstones: snap.tombstones,
    conflicts: snap.conflicts,
    stamps: snap.stamps,
  }
}

function linearChain(ids: readonly string[]): RevisionDoc[] {
  return ids.map((id, i) => makeDoc(id, i === 0 ? [] : [ids[i - 1]!]))
}

function sortedSet(set: Set<string>): string[] {
  return [...set].sort()
}

function numberedIds(count: number, prefix = 'n'): string[] {
  const width = String(count - 1).length
  return Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(width, '0')}`)
}

function numberedChain(count: number, prefix = 'n'): RevisionDoc[] {
  const ids = numberedIds(count, prefix)
  return ids.map((id, i) => makeDoc(id, i === 0 ? [] : [ids[i - 1]!]))
}

describe('RevisionGraph 基础存取', () => {
  it('构造函数可迭代加载，get 命中/未命中，add 立即对后续查询可见', () => {
    const a = makeDoc('a')
    const b = makeDoc('b', ['a'])
    const graph = new RevisionGraph([a, b])
    expect(graph.get('a')).toBe(a)
    expect(graph.get('b')).toBe(b)
    expect(graph.get('ghost')).toBeUndefined()
    expect(graph.ids()).toEqual(['a', 'b'])

    // 同 id 重新加入替换旧文档，祖先查询立即反映新父集（无过期缓存）
    expect(sortedSet(graph.ancestors('a'))).toEqual(['a'])
    const a2 = makeDoc('a', ['b'])
    graph.add(a2)
    expect(graph.get('a')).toBe(a2)
    expect(sortedSet(graph.ancestors('a'))).toEqual(['a', 'b'])
  })

  it('空构造与默认参数安全', () => {
    const graph = new RevisionGraph()
    expect(graph.ids()).toEqual([])
    expect(graph.ancestors('x').size).toBe(0)
    expect(graph.isAncestor('x', 'x')).toBe(false)
    expect(graph.reachableFrom(['x']).size).toBe(0)
    expect(graph.lowestCommonAncestors('x', 'y')).toEqual([])
  })
})

describe('RevisionGraph.ancestors / isAncestor', () => {
  it('线性链：包含自身和全部已知祖先；未知 id 返回空集合', () => {
    const graph = new RevisionGraph(linearChain(['r1', 'r2', 'r3', 'r4']))
    expect(sortedSet(graph.ancestors('r4'))).toEqual(['r1', 'r2', 'r3', 'r4'])
    expect(sortedSet(graph.ancestors('r2'))).toEqual(['r1', 'r2'])
    expect(sortedSet(graph.ancestors('r1'))).toEqual(['r1'])
    expect(graph.ancestors('ghost').size).toBe(0)
  })

  it('缺失父节点安全截断：遍历停止而不抛错', () => {
    const docs = [...linearChain(['r1', 'r2']), makeDoc('x', ['r2', 'ghost']), makeDoc('y', ['ghost'])]
    const graph = new RevisionGraph(docs)
    expect(sortedSet(graph.ancestors('x'))).toEqual(['r1', 'r2', 'x'])
    expect(sortedSet(graph.ancestors('y'))).toEqual(['y'])
  })

  it('isAncestor：祖先判定、反例、已知同 id 自反、未知同 id 为假', () => {
    const graph = new RevisionGraph(linearChain(['r1', 'r2', 'r3']))
    expect(graph.isAncestor('r1', 'r3')).toBe(true)
    expect(graph.isAncestor('r3', 'r1')).toBe(false)
    expect(graph.isAncestor('r2', 'r2')).toBe(true)
    expect(graph.isAncestor('r3', 'r3')).toBe(true)
    expect(graph.isAncestor('ghost', 'ghost')).toBe(false)
    expect(graph.isAncestor('r1', 'ghost')).toBe(false)
    expect(graph.isAncestor('r1', 'r2')).toBe(true)
  })

  it('自父与互父环：有界终止且结果确定', () => {
    const graph = new RevisionGraph([
      makeDoc('self', ['self']),
      makeDoc('a', ['b']),
      makeDoc('b', ['a']),
      makeDoc('h', ['a']),
    ])
    expect(sortedSet(graph.ancestors('self'))).toEqual(['self'])
    expect(sortedSet(graph.ancestors('a'))).toEqual(['a', 'b'])
    expect(sortedSet(graph.ancestors('b'))).toEqual(['a', 'b'])
    expect(sortedSet(graph.ancestors('h'))).toEqual(['a', 'b', 'h'])
  })

  it('超长链迭代遍历不栈溢出', () => {
    const count = 5000
    const ids = numberedIds(count)
    const graph = new RevisionGraph(numberedChain(count))
    const ancestors = graph.ancestors(ids[count - 1]!)
    expect(ancestors.size).toBe(count)
    expect(ancestors.has(ids[0]!)).toBe(true)
    expect(ancestors.has(ids[count - 1]!)).toBe(true)
    expect(graph.isAncestor(ids[0]!, ids[count - 1]!)).toBe(true)
    expect(graph.isAncestor(ids[count - 1]!, ids[0]!)).toBe(false)
  })
})

describe('RevisionGraph.lowestCommonAncestors', () => {
  it('线性链 LCA 与自反', () => {
    const graph = new RevisionGraph(linearChain(['r1', 'r2', 'r3', 'r4']))
    expect(graph.lowestCommonAncestors('r4', 'r2')).toEqual(['r2'])
    expect(graph.lowestCommonAncestors('r4', 'r1')).toEqual(['r1'])
    expect(graph.lowestCommonAncestors('r1', 'r4')).toEqual(['r1'])
    expect(graph.lowestCommonAncestors('r4', 'r4')).toEqual(['r4'])
    expect(graph.lowestCommonAncestors('r2', 'r1')).toEqual(['r1'])
  })

  it('分叉：共同根为唯一 LCA，含 merge 节点与深层分支', () => {
    const graph = new RevisionGraph([
      makeDoc('root'),
      makeDoc('a', ['root']),
      makeDoc('b', ['root']),
      makeDoc('a2', ['a']),
      makeDoc('m', ['b', 'a']),
    ])
    expect(graph.lowestCommonAncestors('a', 'b')).toEqual(['root'])
    expect(graph.lowestCommonAncestors('a2', 'b')).toEqual(['root'])
    expect(graph.lowestCommonAncestors('a', 'root')).toEqual(['root'])
    expect(graph.lowestCommonAncestors('a', 'a')).toEqual(['a'])
    expect(graph.lowestCommonAncestors('m', 'a')).toEqual(['a'])
    expect(graph.lowestCommonAncestors('m', 'b')).toEqual(['b'])
    expect(graph.lowestCommonAncestors('m', 'a2')).toEqual(['a'])
    expect(graph.lowestCommonAncestors('m', 'm')).toEqual(['m'])
  })

  it('无共同祖先或未知 id 返回空数组', () => {
    const graph = new RevisionGraph([makeDoc('x'), makeDoc('y'), makeDoc('x2', ['x'])])
    expect(graph.lowestCommonAncestors('x', 'y')).toEqual([])
    expect(graph.lowestCommonAncestors('x2', 'y')).toEqual([])
    expect(graph.lowestCommonAncestors('ghost', 'x')).toEqual([])
    expect(graph.lowestCommonAncestors('x', 'ghost')).toEqual([])
    expect(graph.lowestCommonAncestors('ghost', 'ghost')).toEqual([])
  })

  it('criss-cross 交叉合并：多个 LCA 过滤共同祖先并排序，结果对称且确定', () => {
    const graph = new RevisionGraph([
      makeDoc('root'),
      makeDoc('x', ['root']),
      makeDoc('y', ['root']),
      makeDoc('m1', ['y', 'x']),
      makeDoc('m2', ['x', 'y']),
      makeDoc('t1', ['m1']),
      makeDoc('t2', ['m2']),
    ])
    expect(graph.lowestCommonAncestors('t1', 't2')).toEqual(['x', 'y'])
    expect(graph.lowestCommonAncestors('t2', 't1')).toEqual(['x', 'y'])
    expect(graph.lowestCommonAncestors('m1', 'm2')).toEqual(['x', 'y'])
    // merge 节点与其未合并分支的后代组合
    expect(graph.lowestCommonAncestors('m1', 't2')).toEqual(['x', 'y'])
  })

  it('历史截断/缺失中间父节点：安全停止，仍可找到可达共同祖先', () => {
    const graph = new RevisionGraph([
      makeDoc('root'),
      makeDoc('child', ['root']),
      makeDoc('leaf', ['mid']),
      makeDoc('partial', ['root', 'mid']),
    ])
    expect(graph.lowestCommonAncestors('leaf', 'leaf')).toEqual(['leaf'])
    expect(graph.lowestCommonAncestors('leaf', 'child')).toEqual([])
    expect(graph.lowestCommonAncestors('partial', 'child')).toEqual(['root'])
    expect(graph.lowestCommonAncestors('leaf', 'ghost')).toEqual([])
  })

  it('自父与互父环：有界终止，不抛异常', () => {
    const graph = new RevisionGraph([
      makeDoc('self', ['self']),
      makeDoc('a', ['b']),
      makeDoc('b', ['a']),
    ])
    expect(graph.lowestCommonAncestors('self', 'self')).toEqual(['self'])
    expect(graph.lowestCommonAncestors('a', 'b')).toEqual([])
  })

  it('重复父 id（G-11）：ancestors 去重且 LCA 结果正确', () => {
    const graph = new RevisionGraph([
      makeDoc('root'),
      makeDoc('a', ['root', 'root']),
      makeDoc('b', ['root', 'root']),
      makeDoc('dup', ['a', 'a', 'b', 'b']),
    ])
    expect(sortedSet(graph.ancestors('dup'))).toEqual(['a', 'b', 'dup', 'root'])
    expect(graph.lowestCommonAncestors('dup', 'a')).toEqual(['a'])
    expect(graph.lowestCommonAncestors('dup', 'b')).toEqual(['b'])
    expect(graph.lowestCommonAncestors('a', 'b')).toEqual(['root'])
  })

  it('截断历史缺父降级：LCA 为空时 synthesizeBaseSnapshot 返回 null', () => {
    const graph = new RevisionGraph([makeDoc('x', ['gone']), makeDoc('y', ['gone'])])
    const lcas = graph.lowestCommonAncestors('x', 'y')
    expect(lcas).toEqual([])
    expect(synthesizeBaseSnapshot(graph, lcas)).toBeNull()

    const partial = new RevisionGraph([
      makeDoc('root'),
      makeDoc('a', ['root']),
      makeDoc('leaf', ['gone']),
    ])
    expect(partial.lowestCommonAncestors('leaf', 'a')).toEqual([])
    expect(
      synthesizeBaseSnapshot(partial, partial.lowestCommonAncestors('leaf', 'a')),
    ).toBeNull()
  })

  it('不修改冻结的文档与父指针数组', () => {
    const docs = deepFreeze([
      makeDoc('root'),
      makeDoc('x', deepFreeze(['root'])),
      makeDoc('y', deepFreeze(['root'])),
      makeDoc('m1', deepFreeze(['y', 'x'])),
      makeDoc('m2', deepFreeze(['x', 'y'])),
    ])
    const graph = new RevisionGraph(docs)
    expect(graph.lowestCommonAncestors('m1', 'm2')).toEqual(['x', 'y'])
    expect(graph.ancestors('m1').has('x')).toBe(true)
    expect(docs[3]!.parents).toEqual(['y', 'x'])
  })
})

describe('RevisionGraph.reachableFrom', () => {
  it('沿父链求传递闭包，包含已知起点并允许多起点/未知忽略', () => {
    const graph = new RevisionGraph([
      makeDoc('root'),
      makeDoc('x', ['root']),
      makeDoc('y', ['root']),
      makeDoc('m1', ['y', 'x']),
      makeDoc('m2', ['x', 'y']),
      makeDoc('t1', ['m1']),
      makeDoc('t2', ['m2']),
    ])
    expect(sortedSet(graph.reachableFrom(['t1']))).toEqual(['m1', 'root', 't1', 'x', 'y'])
    expect(sortedSet(graph.reachableFrom(['t1', 't2']))).toEqual([
      'm1', 'm2', 'root', 't1', 't2', 'x', 'y',
    ])
    expect(sortedSet(graph.reachableFrom(['ghost', 'x']))).toEqual(['root', 'x'])
    expect(sortedSet(graph.reachableFrom(['x', 'x']))).toEqual(['root', 'x'])
    expect(graph.reachableFrom([]).size).toBe(0)
    expect(graph.reachableFrom(['ghost']).size).toBe(0)
  })

  it('缺失父节点截断、环有界、超长链迭代', () => {
    const graph = new RevisionGraph([
      ...linearChain(['r1', 'r2']),
      makeDoc('x', ['r2', 'ghost']),
      makeDoc('h', ['a']),
      makeDoc('a', ['b']),
      makeDoc('b', ['a']),
    ])
    expect(sortedSet(graph.reachableFrom(['x']))).toEqual(['r1', 'r2', 'x'])
    expect(sortedSet(graph.reachableFrom(['h']))).toEqual(['a', 'b', 'h'])

    const count = 5000
    const ids = numberedIds(count)
    const big = new RevisionGraph(numberedChain(count))
    expect(big.reachableFrom([ids[count - 1]!]).size).toBe(count)
  })
})

describe('synthesizeBaseSnapshot', () => {
  function contentGraph(): RevisionGraph {
    return new RevisionGraph([
      makeDoc('a', [], {
        entries: [entry({ uuid: 'e1', label: 'base-a' })],
        tags: [tag('t1', 'Work')],
        stamp: st(1, 'dev-a'),
      }),
      makeDoc('b', [], {
        entries: [entry({ uuid: 'e1', label: 'from-b' }), entry({ uuid: 'e2', label: 'extra' })],
        stamp: st(2, 'dev-b'),
      }),
      makeDoc('c', [], {
        entries: [entry({ uuid: 'e1', label: 'from-c' })],
        tags: [tag('t2', 'Personal')],
        stamp: st(3, 'dev-c'),
      }),
    ])
  }

  function manualFold(graph: RevisionGraph, ids: readonly string[]): SyncSnapshot {
    const sorted = [...ids].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))
    let acc = docToSnapshot(graph.get(sorted[0]!)!)
    for (const id of sorted.slice(1)) {
      acc = mergeState(null, acc, docToSnapshot(graph.get(id)!)).snapshot
    }
    return acc
  }

  it('空列表或全未知返回 null；单个已知返回 docToSnapshot；混合未知过滤', () => {
    const graph = contentGraph()
    expect(synthesizeBaseSnapshot(graph, [])).toBeNull()
    expect(synthesizeBaseSnapshot(graph, ['ghost', 'ghost2'])).toBeNull()

    const a = graph.get('a')!
    const single = synthesizeBaseSnapshot(graph, ['a'])
    expect(single).toEqual(docToSnapshot(a))
    expect(single).toMatchObject({ vault: a.vault })
    expect(synthesizeBaseSnapshot(graph, ['ghost', 'a'])).toEqual(single)
  })

  it('多个 LCA：按 id 排序逐项折叠合并，等于按实现规定合成；传入顺序无关', () => {
    const graph = contentGraph()
    const forward = synthesizeBaseSnapshot(graph, ['c', 'b', 'a'])
    expect(forward).toEqual(manualFold(graph, ['a', 'b', 'c']))
    const reversed = synthesizeBaseSnapshot(graph, ['a', 'b', 'c'])
    expect(canonicalJson(forward!)).toBe(canonicalJson(reversed!))
    expect(synthesizeBaseSnapshot(graph, ['c', 'ghost', 'a', 'b'])).toEqual(forward)
  })

  it('重复 id 按已知列表字面折叠，不改动冻结入参与文档', () => {
    const docs = deepFreeze([
      makeDoc('a', [], { entries: [entry({ uuid: 'e1', label: 'a' })], stamp: st(1, 'dev-a') }),
      makeDoc('b', [], { entries: [entry({ uuid: 'e1', label: 'b' })], stamp: st(2, 'dev-b') }),
    ])
    const graph = new RevisionGraph(docs)
    const ids = deepFreeze(['b', 'a', 'b'])
    const result = synthesizeBaseSnapshot(graph, ids)
    expect(result).toEqual(manualFold(graph, ['b', 'a', 'b']))
    expect(ids).toEqual(['b', 'a', 'b'])
    expect(synthesizeBaseSnapshot(graph, ['a', 'a'])).toEqual(
      mergeState(null, docToSnapshot(docs[0]!), docToSnapshot(docs[0]!)).snapshot,
    )
  })

  it('criss-cross 多 LCA 虚拟基：两端分别三方合并结果规范化等价（G-05 基础）', () => {
    const graph = new RevisionGraph([
      makeDoc('root', [], { entries: [entry({ uuid: 'e1', label: 'base' })], stamp: st(1, 'a') }),
      makeDoc('x', ['root'], { entries: [entry({ uuid: 'e1', label: 'x' })], stamp: st(2, 'x') }),
      makeDoc('y', ['root'], { entries: [entry({ uuid: 'e1', label: 'y' })], stamp: st(2, 'y') }),
      makeDoc('m1', ['y', 'x'], { entries: [entry({ uuid: 'e1', label: 'm1' })], stamp: st(3, 'a') }),
      makeDoc('m2', ['x', 'y'], { entries: [entry({ uuid: 'e1', label: 'm2' })], stamp: st(3, 'b') }),
      makeDoc('t1', ['m1'], { entries: [entry({ uuid: 'e1', label: 'tip1' })], stamp: st(4, 'a') }),
      makeDoc('t2', ['m2'], { entries: [entry({ uuid: 'e1', label: 'tip2' })], stamp: st(4, 'b') }),
    ])
    const lcas1 = graph.lowestCommonAncestors('t1', 't2')
    const lcas2 = graph.lowestCommonAncestors('t2', 't1')
    expect(lcas1).toEqual(['x', 'y'])
    expect(lcas2).toEqual(['x', 'y'])
    const base = synthesizeBaseSnapshot(graph, lcas1)
    expect(base).not.toBeNull()
    const left = mergeState(base, docToSnapshot(graph.get('t1')!), docToSnapshot(graph.get('t2')!))
      .snapshot
    const right = mergeState(base, docToSnapshot(graph.get('t2')!), docToSnapshot(graph.get('t1')!))
      .snapshot
    expect(canonicalJson(left)).toBe(canonicalJson(right))
    expect(synthesizeBaseSnapshot(graph, lcas2)).toEqual(base)
  })
})
