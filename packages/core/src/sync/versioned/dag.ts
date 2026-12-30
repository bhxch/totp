// packages/core/src/sync/versioned/dag.ts
// Task 5：修订 DAG、祖先判定、merge base 与多 LCA 虚拟基合成（spec §7.2 / §7.3 / A-12）
import type { RevisionDoc, SyncSnapshot } from './types'
import { docToSnapshot, mergeState } from './mergeState'

function compareString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * 修订图：父指针 DAG 的内存视图。所有遍历均为迭代实现并带 visited 保护，
 * 遇到缺失父节点安全停止；不修改入参文档。
 */
export class RevisionGraph {
  private readonly docs = new Map<string, RevisionDoc>()

  constructor(docs?: Iterable<RevisionDoc>) {
    if (docs) for (const doc of docs) this.add(doc)
  }

  add(doc: RevisionDoc): void {
    this.docs.set(doc.id, doc)
  }

  get(id: string): RevisionDoc | undefined {
    return this.docs.get(id)
  }

  /** 图内全部修订 id，按字典序排序（确定性）。 */
  ids(): string[] {
    return [...this.docs.keys()].sort(compareString)
  }

  /** id 的全部祖先（含 id 自身，若已知）；未知 id 返回空集合。 */
  ancestors(id: string): Set<string> {
    const result = new Set<string>()
    if (!this.docs.has(id)) return result
    result.add(id)
    const stack: string[] = [id]
    while (stack.length > 0) {
      const doc = this.docs.get(stack.pop()!)!
      for (const parent of doc.parents) {
        if (this.docs.has(parent) && !result.has(parent)) {
          result.add(parent)
          stack.push(parent)
        }
      }
    }
    return result
  }

  /** a 是 b 的祖先（双方为同一已知 id 时自反为真）。 */
  isAncestor(a: string, b: string): boolean {
    return this.ancestors(b).has(a)
  }

  /**
   * 最近公共祖先：公共祖先集合中剔除任意另一个公共祖先的严格祖先，按 id 排序。
   * 无公共祖先或任一 id 未知时返回 []；缺失父节点截断遍历，不抛错；
   * 自父单节点返回自身，互父环中两节点互为严格祖先均被剔除，返回 []。
   */
  lowestCommonAncestors(a: string, b: string): string[] {
    const ancB = this.ancestors(b)
    const common = [...this.ancestors(a)].filter((id) => ancB.has(id))
    if (common.length === 0) return []
    const commonSet = new Set(common)
    // 公共祖先集合向上封闭：若 c 是 d∈common 的严格祖先，则 d 到 c 的父链上每个节点都在 common，
    // 故只需标记「某公共祖先的直接父节点仍在 common」的节点即可在 O(|common|) 内完成最小化。
    const dominated = new Set<string>()
    for (const id of common) {
      const doc = this.docs.get(id)!
      for (const parent of doc.parents) {
        if (parent !== id && commonSet.has(parent)) dominated.add(parent)
      }
    }
    return common.filter((id) => !dominated.has(id)).sort(compareString)
  }

  /** 从给定起点（仅已知 id 生效）沿父链可达的全部节点（含起点自身）。 */
  reachableFrom(ids: Iterable<string>): Set<string> {
    const result = new Set<string>()
    const stack: string[] = []
    for (const id of ids) {
      if (this.docs.has(id) && !result.has(id)) {
        result.add(id)
        stack.push(id)
      }
    }
    while (stack.length > 0) {
      const doc = this.docs.get(stack.pop()!)!
      for (const parent of doc.parents) {
        if (this.docs.has(parent) && !result.has(parent)) {
          result.add(parent)
          stack.push(parent)
        }
      }
    }
    return result
  }
}

/**
 * 由 LCA 列表合成虚拟基快照：过滤未知 id；0 个 → null；1 个 → 该修订快照；
 * 多个 → 按 id 排序依次 mergeState(null, acc, next).snapshot 确定性折叠；
 * 重复 id 不去重，按排序后的字面列表逐项折叠。
 */
export function synthesizeBaseSnapshot(
  graph: RevisionGraph,
  lcaIds: readonly string[],
): SyncSnapshot | null {
  const known = lcaIds.filter((id) => graph.get(id) !== undefined).sort(compareString)
  if (known.length === 0) return null
  const first = graph.get(known[0]!)!
  if (known.length === 1) return docToSnapshot(first)
  let acc = docToSnapshot(first)
  for (let i = 1; i < known.length; i++) {
    acc = mergeState(null, acc, docToSnapshot(graph.get(known[i]!)!)).snapshot
  }
  return acc
}
