// packages/core/src/sync/versioned/gc.ts
// Task 5：历史清理选择（spec §7.2 步骤 8 / P-02 selection）
import type { RevisionGraph } from './dag'

/**
 * 选择可回收修订：从每个当前 ref 头出发保留深度 ≤ historyWindow（头深度 0）的父链可达节点
 * 以及全部已知头；返回图中其余节点 id（字典序排序）。负窗口按 0 处理，缺失父/头忽略，
 * visited 集合保证环路下有界终止。不修改图与入参。
 */
export function selectGarbageRevisions(
  graph: RevisionGraph,
  refHeads: readonly string[],
  historyWindow: number,
): string[] {
  const limit = Math.max(0, Math.floor(historyWindow))
  const kept = new Set<string>()
  let frontier: string[] = []
  for (const head of refHeads) {
    if (graph.get(head) !== undefined && !kept.has(head)) {
      kept.add(head)
      frontier.push(head)
    }
  }
  for (let depth = 0; depth < limit && frontier.length > 0; depth++) {
    const next: string[] = []
    for (const id of frontier) {
      const doc = graph.get(id)!
      for (const parent of doc.parents) {
        if (graph.get(parent) !== undefined && !kept.has(parent)) {
          kept.add(parent)
          next.push(parent)
        }
      }
    }
    frontier = next
  }
  return graph.ids().filter((id) => !kept.has(id))
}
