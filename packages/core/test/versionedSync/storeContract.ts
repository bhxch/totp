// packages/core/test/versionedSync/storeContract.ts
// SyncStore 通用契约套件（测试设计 §5.15 O-01..O-04）：所有 provider 适配器必须全绿方可进入 v2 白名单。
import { describe, expect, it } from 'vitest'
import type { SyncStore } from '../../src/sync/versioned/types'

export interface StoreContractHooks {
  beforeEach?: () => void | Promise<void>
  afterEach?: () => void | Promise<void>
  /** 每个契约用例通过后校验线上请求（如无条件头/Depth 合规）；失败即用例失败。 */
  assertWire?: () => void | Promise<void>
}

function patternBytes(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length)
  let x = (seed >>> 0) || 1
  for (let i = 0; i < length; i++) {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    out[i] = x & 0xff
  }
  return out
}

function bytesEqual(a: Uint8Array | null, b: Uint8Array): boolean {
  if (a === null || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export function runStoreContract(
  makeStore: () => SyncStore | Promise<SyncStore>,
  hooks: StoreContractHooks = {},
): void {
  async function withStore(fn: (store: SyncStore) => Promise<void>): Promise<void> {
    if (hooks.beforeEach !== undefined) await hooks.beforeEach()
    try {
      const store = await makeStore()
      await fn(store)
      if (hooks.assertWire !== undefined) await hooks.assertWire()
    } finally {
      if (hooks.afterEach !== undefined) await hooks.afterEach()
    }
  }

  describe('SyncStore 通用契约（O-01..O-04）', () => {
    it('O-01 空存储/缺失 key/字节保真往返（空、全 0、随机二进制、>1MB）', () => withStore(async (store) => {
      expect(await store.list('')).toEqual([])
      expect(await store.list('refs/')).toEqual([])
      expect(await store.get('missing')).toBeNull()
      expect(await store.get('missing/deep/key')).toBeNull()

      const cases: Array<[string, Uint8Array]> = [
        ['empty', new Uint8Array(0)],
        ['zeros', new Uint8Array(4096)],
        ['binary', patternBytes(4096, 7)],
        ['large', patternBytes(1_200_000, 99)],
      ]
      for (const [key, data] of cases) {
        await store.put(key, data)
        const got = await store.get(key)
        expect(got, `get(${key}) 不应为 null`).not.toBeNull()
        expect(got!.length, `get(${key}) 长度`).toBe(data.length)
        expect(bytesEqual(got, data), `get(${key}) 字节保真`).toBe(true)
      }
      expect(await store.list('')).toEqual(['binary', 'empty', 'large', 'zeros'])
      expect(await store.list('nonexistent/')).toEqual([])
    }))

    it('O-02 任意层级/合法特殊字符 key 往返、前缀过滤、并发异 key、同 key 覆盖', () => withStore(async (store) => {
      const keys = [
        'plain.json',
        'refs/dev-a.json',
        'refs2/sibling.json',
        'other/refs/nested.json',
        'revisions/rev 1.rev',
        '中文/标签 名称.json',
        'pct/%2F+plus.json',
        'deep/a/b/c/d.rev',
      ]
      for (let i = 0; i < keys.length; i++) {
        await store.put(keys[i]!, patternBytes(512 + i, 11 + i))
      }
      for (let i = 0; i < keys.length; i++) {
        expect(bytesEqual(await store.get(keys[i]!), patternBytes(512 + i, 11 + i)), `往返 ${keys[i]}`).toBe(true)
      }
      expect(await store.list('')).toEqual([...keys].sort())
      expect(await store.list('refs/')).toEqual(['refs/dev-a.json'])
      expect(await store.list('revisions/')).toEqual(['revisions/rev 1.rev'])
      expect(await store.list('deep/a/')).toEqual(['deep/a/b/c/d.rev'])
      expect(await store.list('refs/missing/')).toEqual([])

      const concurrentKeys = ['concurrent/a', 'concurrent/b', 'concurrent/c']
      await Promise.all(concurrentKeys.map((k, i) => store.put(k, patternBytes(2048, 100 + i))))
      for (let i = 0; i < concurrentKeys.length; i++) {
        expect(bytesEqual(await store.get(concurrentKeys[i]!), patternBytes(2048, 100 + i)), `并发异 key ${concurrentKeys[i]}`).toBe(true)
      }
      expect(await store.list('concurrent/')).toEqual(concurrentKeys)

      const first = patternBytes(1024, 1)
      const second = patternBytes(1024, 2)
      await store.put('overwrite/key', first)
      expect(bytesEqual(await store.get('overwrite/key'), first)).toBe(true)
      await store.put('overwrite/key', second)
      expect(bytesEqual(await store.get('overwrite/key'), second)).toBe(true)
      expect(await store.list('overwrite/')).toEqual(['overwrite/key'])
    }))

    it('O-03 put→delete→list/get、删除不存在幂等、删除后可重新 put', () => withStore(async (store) => {
      const v1 = patternBytes(300, 3)
      const v2 = patternBytes(300, 4)
      await store.put('del/one', v1)
      await store.put('del/keep', patternBytes(100, 5))
      await store.delete('del/one')
      expect(await store.get('del/one')).toBeNull()
      expect(await store.list('del/')).toEqual(['del/keep'])

      await expect(store.delete('del/one')).resolves.toBeUndefined()
      await expect(store.delete('del/never-existed')).resolves.toBeUndefined()
      await expect(store.delete('never-existed')).resolves.toBeUndefined()

      await store.put('del/one', v2)
      expect(bytesEqual(await store.get('del/one'), v2)).toBe(true)
      expect(await store.list('del/')).toEqual(['del/keep', 'del/one'])
    }))
  })
}
