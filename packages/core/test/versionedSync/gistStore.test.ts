// packages/core/test/versionedSync/gistStore.test.ts
// Task 12：GitHub Gist SyncStore 适配器契约（O-01..O-05/O-11/O-12/O-13）与 fake HTTP 行为测试。
import { afterEach, describe, expect, it } from 'vitest'
import { CloudHttpError, __resetCloudFetchForTest, isAuthError, setCloudFetch } from '../../src/cloud/backend'
import type { CloudCred, CloudProxy, GistCred } from '../../src/cloud/backend'
import {
  GIST_SYNC_MAX_FILENAME_LENGTH,
  createGistSyncStore,
  createSyncStore,
  gistSyncMaxRevisionFileNameLength,
  gistSyncRootFits,
  isVersionedSyncProvider,
  resolveSyncRoot,
} from '../../src/cloud/syncStore'
import { runStoreContract } from './storeContract'
import {
  assertNoConditional,
  bodyBytesOf,
  bytesEqual,
  headersOf,
  jsonRes,
  parseJsonBody,
  textBytes,
} from './helpers/cloudStoreTestUtils'
import type { BaseFakeCall } from './helpers/cloudStoreTestUtils'

const GIST_API = 'https://api.github.com/gists'
const GIST_ID = 'gist-abc123'
const GIST_TOKEN = 'ghp_test_token'
const FILE_PREFIX = 'totp-sync__'
const PAYLOAD_PREFIX = 'TOTP-SYNC-V1:'
const TRUNCATED_ERROR = '同步对象过大：GitHub Gist 单文件超过 1MB 被截断，无法读取完整内容'
const LIST_TRUNCATED_ERROR = '同步对象过多：GitHub Gist 文件列表超过 300 个被截断，无法完整列出'
const TOO_LONG_ERROR = 'GitHub Gist 文件名超过 255 字符'

afterEach(() => {
  __resetCloudFetchForTest()
})

function defaultCred(over: Partial<GistCred> = {}): GistCred {
  return { backend: 'gist', token: GIST_TOKEN, gistId: GIST_ID, ...over }
}

type FakeCall = BaseFakeCall

interface FakeGistFile {
  content: string
  truncated: boolean
}

/** 独立于实现按约定复算文件名：totp-sync__<base64url(utf8(syncRoot + '/' + key))>。 */
function expectedFileName(syncRoot: string, key: string): string {
  return `${FILE_PREFIX}${Buffer.from(`${syncRoot}/${key}`, 'utf8').toString('base64url')}`
}

function decodedScoped(name: string): string {
  expect(name.startsWith(FILE_PREFIX)).toBe(true)
  return Buffer.from(name.slice(FILE_PREFIX.length), 'base64url').toString('utf8')
}

/** 内存 fake GitHub Gist：单 gist 多文件，GET 返回文件清单（超过 listLimit 时顶层 truncated=true），
 *  PATCH 仅按请求体中出现的文件增改删。真实 API 单 gist 文件清单上限 300。 */
class FakeGist {
  readonly files = new Map<string, FakeGistFile>()
  calls: FakeCall[] = []
  exists = true
  listLimit = 300
  override: ((call: FakeCall) => Response | null) | null = null

  reset(): void {
    this.files.clear()
    this.calls = []
    this.exists = true
    this.listLimit = 300
    this.override = null
  }

  install(): void {
    setCloudFetch(async (label, url, init, proxy) => this.handle(label, url, init, proxy))
  }

  private handle(
    label: string,
    url: string,
    init: RequestInit | undefined,
    proxy: CloudProxy | undefined,
  ): Response {
    const u = new URL(url)
    const method = init?.method ?? 'GET'
    const headers = headersOf(init)
    const body = bodyBytesOf(init)
    const json = parseJsonBody(headers, body)
    const call: FakeCall = {
      label,
      method,
      url,
      path: u.pathname,
      query: Object.fromEntries(u.searchParams.entries()),
      headers,
      body,
      proxy,
      json,
    }
    this.calls.push(call)
    if (Object.keys(headers).some((name) => /^if-(match|none-match)$/i.test(name))) {
      return new Response('conditional headers rejected', { status: 412 })
    }
    if (this.override !== null) {
      const overridden = this.override(call)
      if (overridden !== null) return overridden
    }
    return this.route(call, u)
  }

  private route(call: FakeCall, u: URL): Response {
    if (u.origin + u.pathname !== `${GIST_API}/${GIST_ID}` || !this.exists) {
      return jsonRes({ message: 'Not Found' }, 404)
    }
    if (call.method === 'GET') return this.getResponse()
    if (call.method === 'PATCH') return this.patchResponse(call)
    return new Response('method not allowed', { status: 405 })
  }

  private getResponse(): Response {
    const all = [...this.files.entries()]
    const truncated = all.length > this.listLimit
    const files: Record<string, unknown> = {}
    for (const [name, entry] of truncated ? all.slice(0, this.listLimit) : all) {
      files[name] = {
        filename: name,
        type: 'text/plain',
        size: entry.content.length,
        truncated: entry.truncated,
        content: entry.content,
      }
    }
    return jsonRes({ id: GIST_ID, files, truncated })
  }

  private patchResponse(call: FakeCall): Response {
    const parsed = call.json as { files?: unknown } | null
    const changes = parsed?.files
    if (changes === null || typeof changes !== 'object' || Array.isArray(changes)) {
      return new Response('bad request', { status: 400 })
    }
    const entries = Object.entries(changes as Record<string, unknown>)
    for (const [, change] of entries) {
      if (change === null) continue
      if (
        typeof change !== 'object'
        || Array.isArray(change)
        || typeof (change as { content?: unknown }).content !== 'string'
      ) {
        return new Response('bad request', { status: 400 })
      }
    }
    // 仅更新请求体点名的文件；其余既有文件保持原样（真实 Gist PATCH 语义）。
    for (const [name, change] of entries) {
      if (change === null) {
        this.files.delete(name)
      } else {
        this.files.set(name, { content: (change as { content: string }).content, truncated: false })
      }
    }
    return this.getResponse()
  }
}

function runGistContract(credOver: Partial<GistCred> = {}): void {
  const fake = new FakeGist()
  let cred: GistCred
  runStoreContract(() => createSyncStore(cred), {
    beforeEach() {
      fake.reset()
      fake.install()
      cred = defaultCred(credOver)
    },
    assertWire() {
      expect(fake.calls.length).toBeGreaterThan(0)
      const configured = cred
      for (const call of fake.calls) {
        expect(call.proxy).toEqual(configured.proxy ?? { mode: 'none' })
        expect(call.label).toBe('Gist')
        expect(call.url).toBe(`${GIST_API}/${configured.gistId}`)
        expect(call.headers.Authorization).toBe(`Bearer ${configured.token}`)
        assertNoConditional(call)
        if (call.method === 'PATCH') {
          expect(call.headers['Content-Type']).toBe('application/json')
          const body = call.json as { files?: Record<string, unknown> } | null
          expect(Object.keys(body?.files ?? {})).toHaveLength(1)
        }
      }
    },
  })
}

// 契约套件 A：默认 objectPath（单段 syncRoot）。
runGistContract()
// 契约套件 B：多级 objectPath + 自定义 proxy。
runGistContract({
  objectPath: 'nested/dir/totp-backup.totpbackup',
  proxy: { mode: 'custom', url: 'http://127.0.0.1:8080' },
})

describe('Gist SyncStore 工厂与 provider 白名单（O-13）', () => {
  it('createSyncStore 分发 gist；isVersionedSyncProvider 放行全部五个 provider', () => {
    const store = createSyncStore(defaultCred())
    expect(typeof store.list).toBe('function')
    expect(typeof store.get).toBe('function')
    expect(typeof store.put).toBe('function')
    expect(typeof store.delete).toBe('function')
    const direct = createGistSyncStore(defaultCred())
    expect(typeof direct.list).toBe('function')
    for (const provider of ['webdav', 's3', 'gdrive', 'onedrive', 'gist'] as const) {
      expect(isVersionedSyncProvider(provider)).toBe(true)
    }
    expect(() => createSyncStore({ backend: 'ftp' } as unknown as CloudCred)).toThrow('未知的同步 provider')
  })

  it('长 objectPath 预校验：默认 syncRoot 的修订文件名可容纳；超长路径 gistSyncRootFits=false', () => {
    const defaultRoot = resolveSyncRoot(defaultCred())
    expect(gistSyncMaxRevisionFileNameLength(defaultRoot)).toBe(115)
    expect(gistSyncRootFits(defaultRoot)).toBe(true)
    expect(gistSyncRootFits('nested/dir/totp-backup.totpbackup.sync')).toBe(true)
    // 255 字符边界：默认 root 下修订文件名 115，剩余 140 字符余量（base64url 每 3 字节 4 字符）
    const fitsBoundary = `${'a'.repeat(104)}.sync`
    expect(gistSyncMaxRevisionFileNameLength(fitsBoundary)).toBeLessThanOrEqual(GIST_SYNC_MAX_FILENAME_LENGTH)
    const tooLong = `${'a'.repeat(300)}.totpbackup.sync`
    expect(gistSyncMaxRevisionFileNameLength(tooLong)).toBeGreaterThan(GIST_SYNC_MAX_FILENAME_LENGTH)
    expect(gistSyncRootFits(tooLong)).toBe(false)
  })
})

describe('Gist SyncStore key 编码、并发与删除语义（O-11）', () => {
  function setup(credOver: Partial<GistCred> = {}) {
    const fake = new FakeGist()
    fake.install()
    const cred = defaultCred(credOver)
    const store = createGistSyncStore(cred)
    return { fake, cred, store, root: resolveSyncRoot(cred) }
  }

  it('O-11 特殊字符/中文/嵌套/长/相邻 key 编码为无斜杠前缀文件名，唯一可逆且在 255 字符内', async () => {
    const { fake, store, root } = setup()
    const keys = [
      'a',
      'a/b',
      'ab',
      'a.b',
      'a-b',
      'a_b',
      'refs/dev-a.json',
      'refs2/sibling.json',
      '中文/标签 名称.json',
      'pct/%2F+plus.json',
      "it's/a\"b.json",
      'deep/a/b/c/d.rev',
      `revisions/${'x'.repeat(140)}.rev`,
    ]
    const bodies = keys.map((_, i) => textBytes(`body-${i}-${'汉'.repeat(i)}`))
    for (let i = 0; i < keys.length; i++) await store.put(keys[i]!, bodies[i]!)

    expect(await store.list('')).toEqual([...keys].sort())
    expect(fake.files.size).toBe(keys.length)

    const expectedNames = keys.map((key) => expectedFileName(root, key))
    expect(new Set(expectedNames).size).toBe(keys.length)
    const actualNames = [...fake.files.keys()].sort()
    expect(actualNames).toEqual([...expectedNames].sort())
    for (let i = 0; i < actualNames.length; i++) {
      const name = actualNames[i]!
      expect(name.startsWith(FILE_PREFIX)).toBe(true)
      expect(name.includes('/')).toBe(false)
      expect(name).toMatch(/^totp-sync__[A-Za-z0-9_-]+$/)
      expect(name.length).toBeLessThanOrEqual(255)
      const scoped = decodedScoped(name)
      expect(scoped.startsWith(`${root}/`)).toBe(true)
    }
    // 长 key 文件名接近但不超过 255 字符上限
    const longName = expectedFileName(root, keys[keys.length - 1]!)
    expect(longName.length).toBeGreaterThan(200)
    expect(longName.length).toBeLessThanOrEqual(255)

    for (let i = 0; i < keys.length; i++) {
      expect(bytesEqual(await store.get(keys[i]!), bodies[i]!), `往返 ${keys[i]}`).toBe(true)
    }
    // 相邻/兄弟前缀隔离：a 与 a/b、refs/ 与 refs2/ 不互相串入
    expect(await store.list('a/')).toEqual(['a/b'])
    expect(await store.list('a')).toEqual(keys.filter((key) => key.startsWith('a')).sort())
    expect(await store.list('refs/')).toEqual(['refs/dev-a.json'])
    expect(await store.list('refs2/')).toEqual(['refs2/sibling.json'])
    expect(await store.list('revisions/')).toEqual([`revisions/${'x'.repeat(140)}.rev`])
    expect(await store.list('missing/')).toEqual([])

    // 每次 PATCH 的 files 仅含目标文件名，不重发其他文件；内容为带标记 base64 文本
    const patches = fake.calls.filter((call) => call.method === 'PATCH')
    expect(patches).toHaveLength(keys.length)
    for (const call of patches) {
      const body = call.json as { files: Record<string, { content: string }> }
      const names = Object.keys(body.files)
      expect(names).toHaveLength(1)
      expect(body.files[names[0]!]!.content.startsWith(PAYLOAD_PREFIX)).toBe(true)
    }
  })

  it('O-11 两客户端并发 put 不同 key：PATCH 各只提交目标文件，双方 key 均保留', async () => {
    const fake = new FakeGist()
    fake.install()
    const cred = defaultCred()
    const storeA = createGistSyncStore(cred)
    const storeB = createGistSyncStore(cred)
    const bytesA = textBytes('from-A')
    const bytesB = textBytes('from-B')
    await Promise.all([storeA.put('refs/a.json', bytesA), storeB.put('refs/b.json', bytesB)])

    expect(await storeA.list('refs/')).toEqual(['refs/a.json', 'refs/b.json'])
    expect(await storeB.list('refs/')).toEqual(['refs/a.json', 'refs/b.json'])
    expect(bytesEqual(await storeA.get('refs/a.json'), bytesA)).toBe(true)
    expect(bytesEqual(await storeA.get('refs/b.json'), bytesB)).toBe(true)
    expect(bytesEqual(await storeB.get('refs/a.json'), bytesA)).toBe(true)
    expect(bytesEqual(await storeB.get('refs/b.json'), bytesB)).toBe(true)

    const patches = fake.calls.filter((call) => call.method === 'PATCH')
    expect(patches).toHaveLength(2)
    for (const call of patches) {
      const body = call.json as { files: Record<string, unknown> }
      expect(Object.keys(body.files)).toHaveLength(1)
    }
  })

  it('O-11 delete 发送 files:{name:null} 仅目标文件；不存在/缺失 gist 幂等；list 跳过空文件残留', async () => {
    const { fake, store, root } = setup()
    await store.put('del/a', textBytes('A'))
    await store.put('del/b', textBytes('B'))
    await store.put('keep', textBytes('K'))
    const before = new Map(fake.files)

    fake.calls = []
    await store.delete('del/a')
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0]!.method).toBe('PATCH')
    expect(fake.calls[0]!.json).toEqual({ files: { [expectedFileName(root, 'del/a')]: null } })
    expect(await store.get('del/a')).toBeNull()
    expect(await store.list('del/')).toEqual(['del/b'])
    // 其余文件内容不被改动
    expect(fake.files.get(expectedFileName(root, 'del/b'))).toEqual(before.get(expectedFileName(root, 'del/b')))
    expect(fake.files.get(expectedFileName(root, 'keep'))).toEqual(before.get(expectedFileName(root, 'keep')))

    // 删除不存在的文件（gist 存在）：仍只提交目标文件 null，成功幂等
    fake.calls = []
    await expect(store.delete('del/never')).resolves.toBeUndefined()
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0]!.json).toEqual({ files: { [expectedFileName(root, 'del/never')]: null } })

    // 删除后残留空内容文件：list/get 均当作不存在
    fake.files.set(expectedFileName(root, 'residue'), { content: '', truncated: false })
    expect(await store.list('')).toEqual(['del/b', 'keep'])
    expect(await store.get('residue')).toBeNull()

    // gist 本身 404：delete 幂等成功、get 返回 null 且响应体被消费
    fake.exists = false
    fake.calls = []
    await expect(store.delete('del/b')).resolves.toBeUndefined()
    expect(await store.get('del/b')).toBeNull()
    expect(fake.calls.map((call) => call.method)).toEqual(['PATCH', 'GET'])
  })

  it('O-11 get 遇 truncated:true 抛明确中文错误，不返回截断内容；list 仍列出该 key', async () => {
    const { fake, store, root } = setup()
    await store.put('big.bin', textBytes('full-content'))
    const name = expectedFileName(root, 'big.bin')
    const full = fake.files.get(name)!.content
    fake.files.set(name, { content: full.slice(0, 8), truncated: true })

    await expect(store.get('big.bin')).rejects.toThrow(TRUNCATED_ERROR)
    expect(await store.list('')).toEqual(['big.bin'])
  })

  it('O-11 顶层 truncated:true（>300 文件列表被截断）：list 抛明确错误，get 缺失目标抛错而非 null，命中文件仍可读', async () => {
    const { fake, store, root } = setup()
    // 真实 Gist API：文件数 >300 时仅返回前 300 个文件并置顶层 truncated=true。
    const total = 301
    for (let i = 0; i < total; i++) {
      fake.files.set(expectedFileName(root, `refs/k${String(i).padStart(3, '0')}.json`), {
        content: PAYLOAD_PREFIX,
        truncated: false,
      })
    }
    await expect(store.list('')).rejects.toThrow(LIST_TRUNCATED_ERROR)
    await expect(store.list('refs/')).rejects.toThrow(LIST_TRUNCATED_ERROR)
    // 在前 300 个文件内命中：正常读取
    expect(await store.get('refs/k000.json')).toEqual(new Uint8Array(0))
    // 第 301 个文件不在截断响应中：必须报明确错误，不能误判为不存在
    await expect(store.get('refs/k300.json')).rejects.toThrow(LIST_TRUNCATED_ERROR)
    // 目标确实不存在但清单完整（恰好 300 文件，未触发顶层截断）→ null
    fake.files.delete(expectedFileName(root, 'refs/k000.json'))
    expect(await store.get('refs/k000.json')).toBeNull()
    expect(await store.list('refs/')).toHaveLength(300)
  })

  it('O-11 载荷标记/Base64 非法抛格式错误；旧单对象与其他命名空间/非法编码文件名被忽略且不被改写', async () => {
    const { fake, store, root } = setup()
    const legacyName = 'vault-20261010-090000.totpbackup'
    const legacy = { content: 'legacy-single-object', truncated: false }
    fake.files.set(legacyName, legacy)
    fake.files.set('totp-sync__not-base64!', { content: 'x', truncated: false })
    fake.files.set(`totp-sync__${Buffer.from([0xff, 0xfe]).toString('base64url')}`, { content: 'x', truncated: false })
    // 非规范 base64url（末位冗余比特）：解码后重编码不等于原文件名 → 忽略
    fake.files.set('totp-sync__AB', { content: 'x', truncated: false })
    // 指向其他 syncRoot 的合法文件名：不属于本同步源 → 忽略
    fake.files.set(expectedFileName('other-root', 'refs/x.json'), { content: `${PAYLOAD_PREFIX}`, truncated: false })
    // 根自身（key 为空）→ 忽略
    fake.files.set(`${FILE_PREFIX}${Buffer.from(`${root}/`, 'utf8').toString('base64url')}`, { content: 'x', truncated: false })
    fake.files.set(expectedFileName(root, 'bad-marker'), { content: 'plain-text', truncated: false })
    fake.files.set(expectedFileName(root, 'bad-b64'), { content: `${PAYLOAD_PREFIX}***`, truncated: false })

    await expect(store.get('bad-marker')).rejects.toThrow('同步对象格式错误：GitHub Gist 文件缺少同步载荷标记')
    await expect(store.get('bad-b64')).rejects.toThrow('同步对象格式错误：GitHub Gist 文件载荷不是合法 base64')
    expect(await store.list('')).toEqual(['bad-b64', 'bad-marker'])
    expect(await store.get('other-key')).toBeNull()

    await store.put('fresh', textBytes('F'))
    expect(fake.files.get(legacyName)).toBe(legacy)
    const patch = fake.calls.find((call) => call.method === 'PATCH')!
    expect(Object.keys((patch.json as { files: Record<string, unknown> }).files)).toEqual([
      expectedFileName(root, 'fresh'),
    ])
  })

  it('get 载荷畸形长度/填充与非规范尾比特严格拒绝，合法标准 base64（空/单字节）正常解码', async () => {
    const { fake, store, root } = setup()
    const invalidCases: Array<[string, string]> = [
      ['missing-padding', `${PAYLOAD_PREFIX}YQ`],
      ['bad-padding', `${PAYLOAD_PREFIX}YQ=`],
      ['bad-length-1', `${PAYLOAD_PREFIX}A`],
      ['noncanonical-tailbits-2', `${PAYLOAD_PREFIX}AB==`],
      ['noncanonical-tailbits-3', `${PAYLOAD_PREFIX}AAB=`],
    ]
    for (const [key, content] of invalidCases) {
      fake.files.set(expectedFileName(root, key), { content, truncated: false })
      await expect(store.get(key), `get ${key}`).rejects.toThrow(
        '同步对象格式错误：GitHub Gist 文件载荷不是合法 base64',
      )
    }
    fake.files.set(expectedFileName(root, 'valid-empty'), { content: PAYLOAD_PREFIX, truncated: false })
    fake.files.set(expectedFileName(root, 'valid-a'), { content: `${PAYLOAD_PREFIX}YQ==`, truncated: false })
    expect(await store.get('valid-empty')).toEqual(new Uint8Array(0))
    expect(new TextDecoder().decode((await store.get('valid-a'))!)).toBe('a')
  })

  it('O-11 文件名 255 字符精确边界：141 个 x 恰好 255 成功往返，142 个 → 257 抛 key 过长且零请求', async () => {
    const { fake, store, root } = setup()
    expect(root).toBe('totp-backup.totpbackup.sync')
    const key255 = `revisions/${'x'.repeat(141)}.rev`
    const key257 = `revisions/${'x'.repeat(142)}.rev`
    expect(expectedFileName(root, key255)).toHaveLength(255)
    expect(expectedFileName(root, key257)).toHaveLength(257)

    const data = textBytes('boundary-255')
    await store.put(key255, data)
    expect(bytesEqual(await store.get(key255), data)).toBe(true)
    expect(await store.list('revisions/')).toEqual([key255])
    expect(fake.files.has(expectedFileName(root, key255))).toBe(true)

    fake.calls = []
    await expect(store.get(key257)).rejects.toThrow(TOO_LONG_ERROR)
    await expect(store.put(key257, textBytes('x'))).rejects.toThrow(TOO_LONG_ERROR)
    await expect(store.delete(key257)).rejects.toThrow(TOO_LONG_ERROR)
    expect(fake.calls).toEqual([])
    expect(fake.files.has(expectedFileName(root, key257))).toBe(false)
  })

  it('key/prefix 校验与超长文件名：非法/超长 key 本地抛错零请求；合法边界（含 .. 字符）正常', async () => {
    const { fake, store } = setup()
    const badKeys = ['', '/a', 'a/', 'a//b', 'a/./b', 'a/../b', '.', '..', 'a\\b', '../target.totpbackup']
    for (const key of badKeys) {
      await expect(store.get(key), `get ${key}`).rejects.toThrow('无效的同步 key')
      await expect(store.put(key, textBytes('x')), `put ${key}`).rejects.toThrow('无效的同步 key')
      await expect(store.delete(key), `delete ${key}`).rejects.toThrow('无效的同步 key')
    }
    const badPrefixes = ['/refs/', 'refs//', 'refs/./x', 'refs/../x', 'a\\b', '.', '..', '/', 'a//', '../']
    for (const prefix of badPrefixes) {
      await expect(store.list(prefix), `list ${prefix}`).rejects.toThrow('无效的同步前缀')
    }
    expect(fake.calls).toEqual([])

    expect(await store.list('')).toEqual([])
    await store.put('a..b/rev..1.rev', textBytes('ok'))
    expect(await store.list('a..b/')).toEqual(['a..b/rev..1.rev'])
    expect(await store.list('a..b')).toEqual(['a..b/rev..1.rev'])
    expect(await store.list('rev')).toEqual([])

    fake.calls = []
    const tooLong = 'k'.repeat(200)
    await expect(store.get(tooLong)).rejects.toThrow(TOO_LONG_ERROR)
    await expect(store.put(tooLong, textBytes('x'))).rejects.toThrow(TOO_LONG_ERROR)
    await expect(store.delete(tooLong)).rejects.toThrow(TOO_LONG_ERROR)
    expect(fake.calls).toEqual([])
  })

  it('O-05 objectPath 派生 syncRoot：不同源编码到不同文件名互不可见；旧单对象并存不改写', async () => {
    const fake = new FakeGist()
    fake.install()
    const legacyName = 'vault-20261010-090000.totpbackup'
    const legacy = { content: 'legacy-single-object', truncated: false }
    fake.files.set(legacyName, legacy)
    const credA = defaultCred({ objectPath: 'nested/dir/targetA.totpbackup' })
    const credB = defaultCred({ objectPath: 'other/targetB.totpbackup' })
    const storeA = createGistSyncStore(credA)
    const storeB = createGistSyncStore(credB)
    expect(resolveSyncRoot(credA)).toBe('nested/dir/targetA.totpbackup.sync')
    expect(resolveSyncRoot(credB)).toBe('other/targetB.totpbackup.sync')
    const bytesA = textBytes('A')
    const bytesB = textBytes('B')
    await storeA.put('refs/dev-a.json', bytesA)
    await storeB.put('refs/dev-a.json', bytesB)

    expect(await storeA.list('')).toEqual(['refs/dev-a.json'])
    expect(await storeB.list('')).toEqual(['refs/dev-a.json'])
    expect(bytesEqual(await storeA.get('refs/dev-a.json'), bytesA)).toBe(true)
    expect(bytesEqual(await storeB.get('refs/dev-a.json'), bytesB)).toBe(true)
    expect(fake.files.size).toBe(3)
    expect(fake.files.has(expectedFileName(resolveSyncRoot(credA), 'refs/dev-a.json'))).toBe(true)
    expect(fake.files.has(expectedFileName(resolveSyncRoot(credB), 'refs/dev-a.json'))).toBe(true)

    // 删除源 A 的同名 key 不影响源 B
    await storeA.delete('refs/dev-a.json')
    expect(await storeA.get('refs/dev-a.json')).toBeNull()
    expect(bytesEqual(await storeB.get('refs/dev-a.json'), bytesB)).toBe(true)
    expect(await storeB.list('')).toEqual(['refs/dev-a.json'])
    expect(fake.files.get(legacyName)).toBe(legacy)

    // 尾斜杠 objectPath 归一为默认文件名
    const credTrail = defaultCred({ objectPath: 'trail/' })
    expect(resolveSyncRoot(credTrail)).toBe('trail/totp-backup.totpbackup.sync')
    const storeTrail = createGistSyncStore(credTrail)
    await storeTrail.put('revisions/r1.rev', textBytes('R'))
    expect(await storeTrail.list('revisions/')).toEqual(['revisions/r1.rev'])
    expect(fake.files.has(expectedFileName(resolveSyncRoot(credTrail), 'revisions/r1.rev'))).toBe(true)
    expect(fake.files.get(legacyName)).toBe(legacy)
  })

  it('GET 响应缺 files / meta 为 null 容错；非法 JSON 抛错', async () => {
    const { fake, store, root } = setup()
    fake.override = (call) => {
      if (call.method === 'GET') {
        return jsonRes({
          files: {
            'totp-sync__AB': { content: 'x', truncated: false },
            [expectedFileName(root, 'refs/a.json')]: { content: 'x', truncated: false },
            [expectedFileName(root, 'null-meta')]: null,
            other: { content: 'ignored', truncated: false },
          },
        })
      }
      return null
    }
    expect(await store.list('refs/')).toEqual(['refs/a.json'])
    expect(await store.get('null-meta')).toBeNull()
    await expect(store.get('refs/a.json')).rejects.toThrow('同步对象格式错误：GitHub Gist 文件缺少同步载荷标记')

    fake.override = (call) => (call.method === 'GET' ? jsonRes({}) : null)
    expect(await store.list('')).toEqual([])
    expect(await store.get('missing')).toBeNull()

    fake.override = (call) => (call.method === 'GET' ? new Response('not-json {{', { status: 200 }) : null)
    await expect(store.list('')).rejects.toThrow()
    await expect(store.get('missing')).rejects.toThrow()
  })
})

describe('Gist SyncStore 错误语义、代理与网络失败（O-12）', () => {
  function setup(credOver: Partial<GistCred> = {}, fake = new FakeGist()) {
    fake.install()
    const cred = defaultCred(credOver)
    return { fake, cred, store: createGistSyncStore(cred) }
  }

  it('O-12 get 404→null、delete 404 幂等成功；list/put 404 抛带 status 的 CloudHttpError；响应体均消费', async () => {
    const { fake, store } = setup()
    const responses: Response[] = []
    fake.exists = false
    fake.override = () => {
      const res = new Response('not found', { status: 404 })
      responses.push(res)
      return res
    }
    expect(await store.get('missing')).toBeNull()
    expect(await store.delete('gone')).toBeUndefined()
    for (const op of [() => store.list(''), () => store.put('x', textBytes('x'))]) {
      let err: unknown
      try {
        await op()
      } catch (caught) {
        err = caught
      }
      expect(err).toBeInstanceOf(CloudHttpError)
      expect((err as CloudHttpError).status).toBe(404)
      expect((err as Error).message).toContain('Gist 请求失败（HTTP 404）')
    }
    expect(responses).toHaveLength(4)
    expect(responses.every((res) => res.bodyUsed)).toBe(true)
  })

  it('O-12 401/403/503 抛带数字 status 的 CloudHttpError，isAuthError 可判', async () => {
    for (const status of [401, 403, 503]) {
      const fake = new FakeGist()
      fake.override = () => new Response(`err${status}`, { status })
      fake.install()
      const store = createGistSyncStore(defaultCred())
      const ops: Array<() => Promise<unknown>> = [
        () => store.list(''),
        () => store.get('x'),
        () => store.put('x', textBytes('x')),
        () => store.delete('x'),
      ]
      for (const op of ops) {
        let err: unknown
        try {
          await op()
        } catch (caught) {
          err = caught
        }
        expect(err).toBeInstanceOf(CloudHttpError)
        expect((err as CloudHttpError).status).toBe(status)
        expect(isAuthError(err)).toBe(status === 401 || status === 403)
        expect((err as Error).message).toContain(`Gist 请求失败（HTTP ${status}）`)
      }
      expect(fake.calls).toHaveLength(4)
    }
  })

  it('O-12 网络失败错误仅含 host+pathname，不含 token/query；CORS 提示与超时分支', async () => {
    const fake = new FakeGist()
    fake.override = () => {
      throw new TypeError('fetch failed')
    }
    fake.install()
    const cred = defaultCred({ objectPath: 'dir/target.totpbackup' })
    const store = createGistSyncStore(cred)
    let err: Error | null = null
    try {
      await store.list('refs/')
    } catch (caught) {
      err = caught as Error
    }
    expect(err).not.toBeNull()
    expect(err!.message).toContain('Gist 网络请求失败：fetch failed')
    expect(err!.message).toContain('请检查服务端 CORS 配置')
    expect(err!.message).toContain(`api.github.com/gists/${GIST_ID}`)
    expect(err!.message).not.toContain('refs/')
    expect(err!.message).not.toContain(GIST_TOKEN)

    fake.override = () => {
      throw new Error('request timed out')
    }
    let timeoutErr: Error | null = null
    try {
      await store.put('refs/a.json', textBytes('a'))
    } catch (caught) {
      timeoutErr = caught as Error
    }
    expect(timeoutErr!.message).toContain('Gist 网络请求失败：request timed out')
    expect(timeoutErr!.message).toContain(`api.github.com/gists/${GIST_ID}`)
    expect(timeoutErr!.message).not.toContain('CORS')
    expect(timeoutErr!.message).not.toContain(GIST_TOKEN)
  })

  it('O-12 cred.proxy 经 cloudFetch 透传到注入层；全部方法无条件下头且仅携带目标文件', async () => {
    const proxy: CloudProxy = { mode: 'custom', url: 'socks5h://127.0.0.1:7890' }
    const { fake, store } = setup({ proxy })
    const data = textBytes('v')
    await store.put('k.json', data)
    expect(bytesEqual(await store.get('k.json'), data)).toBe(true)
    expect(await store.list('')).toEqual(['k.json'])
    await store.delete('k.json')
    expect(await store.list('')).toEqual([])
    expect(fake.calls.length).toBeGreaterThanOrEqual(5)
    expect(fake.calls.every((call) => call.proxy === proxy)).toBe(true)
    for (const call of fake.calls) {
      assertNoConditional(call)
      expect(call.label).toBe('Gist')
      expect(call.headers.Authorization).toBe(`Bearer ${GIST_TOKEN}`)
      expect(call.url).toBe(`${GIST_API}/${GIST_ID}`)
    }
  })
})
