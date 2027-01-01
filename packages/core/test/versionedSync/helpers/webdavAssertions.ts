// packages/core/test/versionedSync/helpers/webdavAssertions.ts
// Mock WebDAV 请求日志/违规记录断言 helper（测试设计 §3.3 断言 helper）。
import { expect } from 'vitest'
import type { MockWebdav, RequestLogEntry } from './mockWebdav'

export type LogLike = RequestLogEntry[] | { log: RequestLogEntry[] }

function entriesOf(input: LogLike, mark?: number): RequestLogEntry[] {
  const all = Array.isArray(input) ? input : input.log
  return mark === undefined ? all : all.slice(mark)
}

/** 自 mark（或全量日志）起不得出现任何写请求（PUT/DELETE/MKCOL）。 */
export function expectZeroWrite(input: LogLike, mark?: number): void {
  const writes = entriesOf(input, mark).filter(
    (e) => e.method === 'PUT' || e.method === 'DELETE' || e.method === 'MKCOL',
  )
  expect(writes, `期望零写，实际发生 ${writes.length} 次写请求`).toEqual([])
}

/** 无状态 path 匹配：字符串精确匹配；正则剥离 g/y 标志后重编译，避免 lastIndex 残留造成漏匹配。 */
function matchesPath(pattern: string | RegExp, path: string): boolean {
  if (typeof pattern === 'string') return path === pattern
  const flags = pattern.flags.replace(/[gy]/g, '')
  return new RegExp(pattern.source, flags).test(path)
}

/** 按 key 统计匹配 pattern 的 PUT 请求次数（pattern 为字符串时精确匹配 path，正则为 test）。 */
export function putCounts(input: LogLike, pattern: string | RegExp = /.*/): Record<string, number> {
  const out: Record<string, number> = {}
  for (const e of entriesOf(input)) {
    if (e.method !== 'PUT') continue
    if (!matchesPath(pattern, e.path)) continue
    out[e.path] = (out[e.path] ?? 0) + 1
  }
  return out
}

/** 断言 PUT 次数：expected 为数字时要求每个匹配 key 次数相等；为 Record 时整体相等；省略仅返回计数。
 * 提供了 expected 时要求 pattern 至少匹配到一次 PUT（避免“零匹配即真空通过”的假阳性）。 */
export function expectPutCounts(
  input: LogLike,
  pattern: string | RegExp,
  expected?: number | Record<string, number>,
): Record<string, number> {
  const counts = putCounts(input, pattern)
  if (expected !== undefined) {
    expect(
      Object.keys(counts).length,
      `expectPutCounts：模式 ${String(pattern)} 未匹配到任何 PUT 请求`,
    ).toBeGreaterThan(0)
  }
  if (typeof expected === 'number') {
    for (const [path, n] of Object.entries(counts)) {
      expect(n, `PUT 次数 ${path}`).toBe(expected)
    }
  } else if (expected !== undefined) {
    expect(counts).toEqual(expected)
  }
  return counts
}

/** 修订不可变：revisions/* key 默认最多一次 PUT，且任何情况下不得出现不同字节的 PUT。 */
export function expectRevisionImmutable(
  input: LogLike,
  opts: { allowIdenticalRetry?: boolean } = {},
): void {
  const byKey = new Map<string, RequestLogEntry[]>()
  for (const e of entriesOf(input)) {
    if (e.method !== 'PUT' || !/(?:^|\/)revisions\/[^/]+$/.test(e.path)) continue
    const list = byKey.get(e.path) ?? []
    list.push(e)
    byKey.set(e.path, list)
  }
  for (const [path, entries] of byKey) {
    if (opts.allowIdenticalRetry !== true) {
      expect(entries.length, `修订 ${path} PUT 次数`).toBeLessThanOrEqual(1)
    }
    const hashes = new Set(entries.map((e) => e.requestSha256))
    expect(hashes.size, `修订 ${path} 出现不同字节 PUT`).toBeLessThanOrEqual(1)
  }
}

export function expectNoConditionalHeaders(input: LogLike): void {
  for (const e of entriesOf(input)) {
    expect(e.conditionalHeaders, `${e.method} ${e.path} 携带条件头`).toBeNull()
  }
}

export function expectNoDepthInfinity(input: LogLike): void {
  for (const e of entriesOf(input)) {
    if (e.method === 'PROPFIND') {
      expect(e.depth, `PROPFIND ${e.path} Depth`).not.toBe('infinity')
      expect(e.depthInfinityViolation, `PROPFIND ${e.path} 不得触发 Depth infinity 违规`).toBe(false)
    }
  }
}

export function expectNoViolations(server: Pick<MockWebdav, 'violations'>): void {
  expect(server.violations, 'Mock WebDAV 违规记录').toEqual([])
}
