// packages/core/test/versionedSync/helpers/cloudStoreTestUtils.ts
// Google Drive / OneDrive SyncStore fake HTTP 测试共享工具：响应构造、请求体读取、字节比较与无条件头断言。
import { expect } from 'vitest'
import type { CloudProxy } from '../../../src/cloud/backend'

/** fake HTTP 记录的单次请求公共字段（各 provider fake 可扩展 provider 专属解析字段）。 */
export interface BaseFakeCall {
  label: string
  method: string
  url: string
  path: string
  query: Record<string, string>
  headers: Record<string, string>
  body: Uint8Array | null
  proxy: CloudProxy | undefined
  json: unknown
}

export function textBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

export function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

export function headersOf(init?: RequestInit): Record<string, string> {
  return { ...((init?.headers as Record<string, string> | undefined) ?? {}) }
}

export function bodyBytesOf(init?: RequestInit): Uint8Array | null {
  const body = init?.body
  if (typeof body === 'string') return new TextEncoder().encode(body)
  if (body instanceof URLSearchParams) return new TextEncoder().encode(body.toString())
  if (body instanceof Uint8Array) return body.slice()
  return null
}

/** Content-Type 为 JSON 时解析请求体；非法 JSON 返回 null（fake 路由按坏请求处理）。 */
export function parseJsonBody(headers: Record<string, string>, body: Uint8Array | null): unknown {
  if (body === null || !/json/i.test(headers['Content-Type'] ?? '')) return null
  try {
    return JSON.parse(new TextDecoder().decode(body))
  } catch {
    return null
  }
}

export function bytesEqual(a: Uint8Array | null, b: Uint8Array): boolean {
  if (a === null || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/** 断言请求未携带 If-Match / If-None-Match（O-04：不依赖 ETag/条件写）。 */
export function assertNoConditional(call: { method: string; url: string; headers: Record<string, string> }): void {
  const conditional = Object.keys(call.headers).filter((name) => /^if-(match|none-match)$/i.test(name))
  expect(conditional, `${call.method} ${call.url} 不得发送条件头`).toEqual([])
}
