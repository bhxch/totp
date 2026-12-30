// packages/core/test/versionedSync/helpers/revisionGraph.ts
// 测试辅助：解密 Mock WebDAV 上全部 revisions/*.rev 与 refs/*.json，校验 filename↔id 并暴露图结构。
import type { MockWebdav } from './mockWebdav'
import { decodeRevisionDoc, parseRef, type RefDoc } from '../../../src/sync/versioned/revisionDoc'
import type { RevisionDoc } from '../../../src/sync/versioned/types'

export interface RevisionGraphOptions {
  server: MockWebdav
  root: string
  password: string
  /** true（默认）：遇到损坏修订/ID 不匹配立即抛错；false：收集到 errors 并跳过该节点。 */
  strict?: boolean
}

export interface RevisionGraphError {
  path: string
  message: string
}

export interface RevisionGraphView {
  nodes: Map<string, RevisionDoc>
  refs: Map<string, RefDoc>
  roots: RevisionDoc[]
  orphans: RevisionDoc[]
  errors: RevisionGraphError[]
  invalidRefs: string[]
  edges: Array<{ from: string; to: string }>
  ids(): string[]
  refHeads(): string[]
  ancestors(id: string): Set<string>
  isAncestor(a: string, b: string): boolean
  reachableFrom(id: string): Set<string>
  reachableFromRefs(): Set<string>
}

function trimSlashes(p: string): string {
  return p.replace(/^\/+/, '').replace(/\/+$/, '')
}

function compareString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * 读取服务器上一份同步根下的全部修订与 ref。修订按 filename 期望 id 严格校验（filename 与文档 id 一致）；
 * 孤儿 = 无法从任何有效 ref 头沿父链到达的节点。
 */
export async function loadRevisionGraph(opts: RevisionGraphOptions): Promise<RevisionGraphView> {
  const root = trimSlashes(opts.root)
  const strict = opts.strict !== false
  const nodes = new Map<string, RevisionDoc>()
  const errors: RevisionGraphError[] = []

  const revPrefix = root === '' ? 'revisions/' : `${root}/revisions/`
  for (const path of opts.server.listKeys(revPrefix, { includeHidden: true })) {
    if (!path.endsWith('.rev')) continue
    const rel = path.slice(revPrefix.length)
    const id = rel.slice(0, -'.rev'.length)
    const bytes = opts.server.readObject(path)
    if (bytes === null) continue
    try {
      const doc = await decodeRevisionDoc(bytes, opts.password, id)
      nodes.set(doc.id, doc)
    } catch (err) {
      if (strict) {
        throw new Error(`修订图解析失败（${path}）：${(err as Error).message}`)
      }
      errors.push({ path, message: (err as Error).message })
    }
  }

  const refs = new Map<string, RefDoc>()
  const invalidRefs: string[] = []
  const refPrefix = root === '' ? 'refs/' : `${root}/refs/`
  for (const path of opts.server.listKeys(refPrefix, { includeHidden: true })) {
    if (!path.endsWith('.json')) {
      invalidRefs.push(path)
      continue
    }
    const rel = path.slice(refPrefix.length)
    const deviceId = rel.slice(0, -'.json'.length)
    if (deviceId === '' || deviceId.includes('/') || deviceId.includes('\\') || deviceId.includes('..')) {
      invalidRefs.push(path)
      continue
    }
    const bytes = opts.server.readObject(path)
    const ref = bytes === null ? null : parseRef(bytes)
    if (ref === null) {
      invalidRefs.push(path)
      continue
    }
    refs.set(deviceId, ref)
  }

  const edges: Array<{ from: string; to: string }> = []
  for (const doc of nodes.values()) {
    for (const parent of doc.parents) edges.push({ from: doc.id, to: parent })
  }

  const ancestors = (id: string): Set<string> => {
    const out = new Set<string>()
    if (!nodes.has(id)) return out
    out.add(id)
    const stack = [id]
    while (stack.length > 0) {
      const doc = nodes.get(stack.pop()!)!
      for (const parent of doc.parents) {
        if (nodes.has(parent) && !out.has(parent)) {
          out.add(parent)
          stack.push(parent)
        }
      }
    }
    return out
  }

  const reachableFrom = (id: string): Set<string> => ancestors(id)

  const reachableFromRefs = (): Set<string> => {
    const out = new Set<string>()
    for (const ref of refs.values()) {
      for (const id of ancestors(ref.head)) out.add(id)
    }
    return out
  }

  const sortedIds = [...nodes.keys()].sort(compareString)
  const roots = sortedIds.filter((id) => nodes.get(id)!.parents.length === 0).map((id) => nodes.get(id)!)
  const reachable = reachableFromRefs()
  const orphans = sortedIds.filter((id) => !reachable.has(id)).map((id) => nodes.get(id)!)

  return {
    nodes,
    refs,
    roots,
    orphans,
    errors,
    invalidRefs,
    edges,
    ids: () => [...sortedIds],
    refHeads: () => [...new Set([...refs.values()].map((r) => r.head))].sort(compareString),
    ancestors,
    isAncestor: (a, b) => ancestors(b).has(a),
    reachableFrom,
    reachableFromRefs,
  }
}
