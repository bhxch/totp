// packages/core/test/versionedSync/webdavStore.test.ts
// Task 6：SyncStore 工厂 + WebDAV 适配器契约（O-01..O-07）与 Mock WebDAV 自测。
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { MockWebdav } from './helpers/mockWebdav'
import type { FaultAction, MockWebdavOptions, RequestLogEntry } from './helpers/mockWebdav'
import {
  expectNoConditionalHeaders,
  expectNoDepthInfinity,
  expectNoViolations,
  expectPutCounts,
  expectRevisionImmutable,
  expectZeroWrite,
  putCounts,
} from './helpers/webdavAssertions'
import { runStoreContract } from './storeContract'
import { createSyncStore, createWebdavSyncStore, isVersionedSyncProvider, resolveSyncRoot } from '../../src/cloud/syncStore'
import { CloudHttpError, __resetCloudFetchForTest, isAuthError, setCloudFetch } from '../../src/cloud/backend'
import type { CloudCred, CloudProxy, WebdavCred } from '../../src/cloud/backend'
import type { SyncStore } from '../../src/sync/versioned/types'

const SYNC_ROOT = 'totp-backup.totpbackup.sync'
const activeMocks: MockWebdav[] = []
const contractServers: MockWebdav[] = []

afterEach(async () => {
  __resetCloudFetchForTest()
  for (const m of activeMocks.splice(0)) await m.close()
})
// 契约 describe 的服务器跨用例共享（beforeEach 重置状态），统一在文件收尾关闭。
afterAll(async () => {
  for (const m of contractServers.splice(0)) await m.close()
})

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

function textBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

function basic(user: string, pass: string): string {
  return `Basic ${btoa(`${user}:${pass}`)}`
}

function webdavCred(server: MockWebdav, over: Partial<WebdavCred> = {}): WebdavCred {
  return { backend: 'webdav', serverUrl: server.url(), username: 'user', password: 'pass', ...over }
}

interface TestCtx {
  mock: MockWebdav
  cred: WebdavCred
  store: SyncStore
  root: string
}

async function setup(opts: MockWebdavOptions = {}, credOver: Partial<WebdavCred> = {}): Promise<TestCtx> {
  const mock = new MockWebdav(opts)
  await mock.start()
  activeMocks.push(mock)
  const cred = webdavCred(mock, credOver)
  return { mock, cred, store: createSyncStore(cred), root: resolveSyncRoot(cred) }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function seedUrlPrefixCollections(server: MockWebdav, urlPath: string): void {
  let acc = ''
  for (const seg of urlPath.split('/').filter((s) => s !== '')) {
    acc = acc === '' ? seg : `${acc}/${seg}`
    server.collections.add(acc)
  }
}

function runWebdavContract(
  opts: MockWebdavOptions,
  credOver: Partial<WebdavCred> = {},
  urlPath = '',
): void {
  const server = new MockWebdav(opts)
  contractServers.push(server)
  let cred: WebdavCred
  runStoreContract(() => createSyncStore(cred), {
    async beforeEach() {
      await server.start()
      server.objects.clear()
      server.collections = new Set([''])
      seedUrlPrefixCollections(server, urlPath)
      server.hidden.clear()
      server.control.clearFaults()
      server.resetLog()
      server.resetMonitor()
      cred = { ...webdavCred(server, credOver), serverUrl: `${server.url()}${urlPath}` }
    },
    assertWire() {
      expect(server.log.length).toBeGreaterThan(0)
      expectNoConditionalHeaders(server.log)
      expectNoDepthInfinity(server.log)
      expect(server.depthInfinityViolations).toBe(0)
      expectNoViolations(server)
    },
  })
}

// 契约套件 A：D 前缀 / 绝对 href / 百分号编码 / 尾斜杠 / 无 ETag / 拒条件头 / serverUrl 含 /dav 前缀。
runWebdavContract({
  xmlNamespacePrefix: 'D',
  hrefMode: 'absolute',
  hrefEncoding: 'percent',
  trailingSlashCollections: true,
  etag: false,
  rejectConditionalHeaders: true,
}, {}, '/dav')
// 契约套件 B：无前缀 / 根相对 href / 无尾斜杠 / 多级 objectPath / 父缺失 409 / Nextcloud 风格 serverUrl 前缀。
runWebdavContract({
  xmlNamespacePrefix: '',
  hrefMode: 'path',
  hrefEncoding: 'percent',
  trailingSlashCollections: false,
  etag: false,
  rejectConditionalHeaders: true,
  ancestorsNotFound: true,
}, { objectPath: 'nested/dir/totp-backup.totpbackup' }, '/remote.php/dav/files/u')

describe('SyncStore 工厂、同步根与 provider 白名单', () => {
  const base: WebdavCred = { backend: 'webdav', serverUrl: 'https://dav.example.com', username: 'u', password: 'p' }

  it('resolveSyncRoot = resolveObjectPath + .sync（根、多级、尾斜杠、非法路径透传）', () => {
    expect(resolveSyncRoot(base)).toBe('totp-backup.totpbackup.sync')
    expect(resolveSyncRoot({ ...base, objectPath: 'dir/sub/x.totpbackup' })).toBe('dir/sub/x.totpbackup.sync')
    expect(resolveSyncRoot({ ...base, objectPath: 'nested/' })).toBe('nested/totp-backup.totpbackup.sync')
    expect(resolveSyncRoot({ ...base, objectPath: '/a//b/x.totpbackup' })).toBe('a/b/x.totpbackup.sync')
    expect(() => resolveSyncRoot({ ...base, objectPath: '../x' })).toThrow('云端路径不允许相对段')
  })

  it('createSyncStore：webdav/s3/gdrive/onedrive/gist 返回适配器', () => {
    const s3Cred: CloudCred = { backend: 's3', region: 'us-east-1', bucket: 'b', accessKeyId: 'a', secretAccessKey: 's' }
    const gdriveCred: CloudCred = { backend: 'gdrive', accessToken: 't' }
    const onedriveCred: CloudCred = { backend: 'onedrive', accessToken: 't' }
    const gistCred: CloudCred = { backend: 'gist', token: 't', gistId: 'g' }
    for (const cred of [base, s3Cred, gdriveCred, onedriveCred, gistCred]) {
      const store = createSyncStore(cred)
      expect(typeof store.list).toBe('function')
      expect(typeof store.get).toBe('function')
      expect(typeof store.put).toBe('function')
      expect(typeof store.delete).toBe('function')
    }

    // 运行时未知 backend（绕过类型联合）
    expect(() => createSyncStore({ backend: 'ftp' } as unknown as CloudCred)).toThrow('未知的同步 provider')
  })

  it('isVersionedSyncProvider 白名单放行 webdav/s3/gdrive/onedrive/gist', () => {
    for (const p of ['webdav', 's3', 'gdrive', 'onedrive', 'gist'] as const) {
      expect(isVersionedSyncProvider(p)).toBe(true)
    }
  })

  it('createWebdavSyncStore 各方法经 cloudFetch 透传 cred.proxy', async () => {
    const captured: Array<CloudProxy | undefined> = []
    const data = new Uint8Array([1, 2, 3, 4])
    setCloudFetch(async (_label, _url, init, proxy) => {
      captured.push(proxy)
      if (init?.method === 'MKCOL') return new Response(null, { status: 201 })
      if (init?.method === 'PUT') return new Response(null, { status: 201 })
      if (init?.method === 'GET') return new Response(data.slice().buffer as ArrayBuffer, { status: 200 })
      if (init?.method === 'PROPFIND') return new Response(null, { status: 404 })
      return new Response(null, { status: 404 })
    })
    const proxy: CloudProxy = { mode: 'custom', url: 'socks5h://127.0.0.1:7890' }
    const store = createWebdavSyncStore({ ...base, proxy })
    expect(await store.list('')).toEqual([])
    expect(bytesEqual(await store.get('k'), data)).toBe(true)
    await store.put('k', data)
    await store.delete('k')
    expect(captured.length).toBeGreaterThanOrEqual(5)
    expect(captured.every((p) => p === proxy)).toBe(true)
  })
})

describe('WebDAV SyncStore 路径与协议行为（O-05/O-06）', () => {
  it('O-05 syncRoot 与旧单对象并存；不同 objectPath 互不干扰；尾斜杠目录归一', async () => {
    const { mock, store, root } = await setup({}, { objectPath: 'dir/target.totpbackup' })
    const legacy = textBytes('legacy-single-object')
    mock.seedObject('dir/target.totpbackup', legacy)
    expect(root).toBe('dir/target.totpbackup.sync')

    const credB = webdavCred(mock, { objectPath: 'dir/other.totpbackup' })
    const storeB = createSyncStore(credB)
    const rootB = resolveSyncRoot(credB)
    const bytesA = patternBytes(256, 1)
    const bytesB = patternBytes(256, 2)
    await store.put('refs/dev-a.json', bytesA)
    await storeB.put('refs/dev-a.json', bytesB)

    expect(bytesEqual(mock.readObject('dir/target.totpbackup'), legacy)).toBe(true)
    expect(bytesEqual(await store.get('refs/dev-a.json'), bytesA)).toBe(true)
    expect(bytesEqual(await storeB.get('refs/dev-a.json'), bytesB)).toBe(true)
    expect(await store.list('')).toEqual(['refs/dev-a.json'])
    expect(await storeB.list('')).toEqual(['refs/dev-a.json'])
    expect(mock.listKeys('dir/target.totpbackup.sync/')).toEqual([`${root}/refs/dev-a.json`])
    expect(mock.listKeys('dir/other.totpbackup.sync/')).toEqual([`${rootB}/refs/dev-a.json`])

    // 尾斜杠 objectPath 视为目录意向：syncRoot 落在目录内
    const credC = webdavCred(mock, { objectPath: 'trail/' })
    const storeC = createSyncStore(credC)
    expect(resolveSyncRoot(credC)).toBe('trail/totp-backup.totpbackup.sync')
    await storeC.put('revisions/r1.rev', bytesA)
    expect(await storeC.list('revisions/')).toEqual(['revisions/r1.rev'])
    expect(mock.listKeys('trail/')).toEqual(['trail/totp-backup.totpbackup.sync/revisions/r1.rev'])

    for (const e of mock.log) {
      expect(e.path.startsWith('/')).toBe(false)
      expect(e.path.includes('//')).toBe(false)
      expect(e.path.includes('/./')).toBe(false)
    }
  })

  it('校验 key/prefix：拒绝空值/空段/前后斜杠/相对段/反斜杠且不发任何请求', async () => {
    const { mock, store } = await setup()
    const legacy = textBytes('legacy-single-object')
    mock.seedObject('totp-backup.totpbackup', legacy)
    mock.resetLog()
    const badKeys = ['', '/a', 'a/', 'a//b', 'a/./b', 'a/../b', '.', '..', 'a\\b', '../totp-backup.totpbackup']
    for (const key of badKeys) {
      await expect(store.get(key), `get ${key}`).rejects.toThrow('无效的同步 key')
      await expect(store.put(key, patternBytes(8, 1)), `put ${key}`).rejects.toThrow('无效的同步 key')
      await expect(store.delete(key), `delete ${key}`).rejects.toThrow('无效的同步 key')
    }
    const badPrefixes = ['/refs/', 'refs//', 'refs/./x', 'refs/../x', 'a\\b', '.', '..', '/', 'a//']
    for (const prefix of badPrefixes) {
      await expect(store.list(prefix), `list ${prefix}`).rejects.toThrow('无效的同步前缀')
    }
    expect(mock.log).toEqual([])
    expect(bytesEqual(mock.readObject('totp-backup.totpbackup'), legacy)).toBe(true)

    // 合法边界：空 prefix、单尾斜杠前缀、含 '..' 字符（非相对段）的 key 均允许
    expect(await store.list('')).toEqual([])
    await store.put('a..b/rev..1.rev', patternBytes(8, 2))
    expect(await store.list('a..b/')).toEqual(['a..b/rev..1.rev'])
    expect(await store.list('a..b')).toEqual(['a..b/rev..1.rev'])
  })

  it('serverUrl 含路径前缀（/dav、Nextcloud 风格）解析绝对与根相对 href；无前缀 href 兜底', async () => {
    const mock = new MockWebdav({ xmlNamespacePrefix: '', hrefMode: 'path', hrefEncoding: 'percent' })
    await mock.start()
    activeMocks.push(mock)
    const prefix = 'remote.php/dav/files/u'
    seedUrlPrefixCollections(mock, prefix)
    const cred: WebdavCred = { ...webdavCred(mock), serverUrl: `${mock.url()}/${prefix}/` }
    const store = createSyncStore(cred)
    const bytes = patternBytes(64, 3)
    await store.put('refs/p.json', bytes)
    expect(await store.list('refs/')).toEqual(['refs/p.json'])
    expect(bytesEqual(await store.get('refs/p.json'), bytes)).toBe(true)

    mock.setOptions({ hrefMode: 'absolute' })
    expect(await store.list('')).toEqual(['refs/p.json'])

    // 服务端剥离前缀只回 syncRoot-only href：兜底候选仍匹配
    const strippedXml = `<d:multistatus xmlns:d="DAV:">
  <d:response><d:href>/totp-backup.totpbackup.sync/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
  <d:response><d:href>/totp-backup.totpbackup.sync/x.json</d:href><d:propstat><d:prop><d:resourcetype/></d:prop></d:propstat></d:response>
</d:multistatus>`
    setCloudFetch(async () => new Response(strippedXml, { status: 207 }))
    expect(await store.list('')).toEqual(['x.json'])
    // 非法 serverUrl（new URL 抛错）退化为仅 syncRoot 匹配
    const badUrlStore = createWebdavSyncStore({ backend: 'webdav', serverUrl: 'not-a-url', username: 'u', password: 'p' })
    expect(await badUrlStore.list('')).toEqual(['x.json'])
  })

  it('MKCOL/PUT/DELETE/404 响应体均被消费（避免连接占用）', async () => {
    const responses: Response[] = []
    const data = patternBytes(16, 4)
    setCloudFetch(async (_label, _url, init) => {
      let res: Response
      if (init?.method === 'MKCOL') res = new Response('exists', { status: 405 })
      else if (init?.method === 'PUT') res = new Response('ok', { status: 201 })
      else if (init?.method === 'GET') res = new Response('nf', { status: 404 })
      else if (init?.method === 'DELETE') res = new Response('deleted', { status: 200 })
      else res = new Response('', { status: 404 })
      responses.push(res)
      return res
    })
    const store = createWebdavSyncStore({ backend: 'webdav', serverUrl: 'https://dav.example.com', username: 'u', password: 'p' })
    await expect(store.put('refs/a.json', data)).rejects.toThrow('云端校验失败：上传内容与回读不一致')
    await store.delete('refs/a.json')
    expect(responses.length).toBeGreaterThanOrEqual(4)
    expect(responses.every((r) => r.bodyUsed)).toBe(true)
  })

  it('Basic 认证使用 UTF-8 base64（非 Latin1 凭据）', async () => {
    const mock = new MockWebdav({ users: { '用户': '口令🔐' } })
    await mock.start()
    activeMocks.push(mock)
    const store = createSyncStore({ backend: 'webdav', serverUrl: mock.url(), username: '用户', password: '口令🔐' })
    const bytes = patternBytes(32, 5)
    await store.put('refs/utf8.json', bytes)
    expect(bytesEqual(await store.get('refs/utf8.json'), bytes)).toBe(true)
    expect(await store.list('refs/')).toEqual(['refs/utf8.json'])
    expect(mock.log.every((e) => e.client === '用户')).toBe(true)
  })

  it('O-06 put 逐级 MKCOL（405 已存在容忍）+ PUT + GET 回读校验；无 ETag 可用', async () => {
    const { mock, store, root } = await setup()
    const bytes = patternBytes(512, 9)
    await store.put('a/b/c.rev', bytes)
    const first = mock.log
    const mkcols = first.filter((e) => e.method === 'MKCOL')
    expect(mkcols.map((e) => e.path)).toEqual([SYNC_ROOT, `${SYNC_ROOT}/a`, `${SYNC_ROOT}/a/b`])
    expect(mkcols.map((e) => e.status)).toEqual([201, 201, 201])
    const methods = first.map((e) => e.method)
    expect(methods).toEqual(['MKCOL', 'MKCOL', 'MKCOL', 'PUT', 'GET'])
    const putEntry = first.find((e) => e.method === 'PUT')!
    expect(putEntry.path).toBe(`${root}/a/b/c.rev`)
    expect(putEntry.status).toBe(201)
    expect(putEntry.committed).toBe(true)
    expect(putEntry.requestBytes).toBe(bytes.length)
    expect(putEntry.requestSha256).toMatch(/^[0-9a-f]{64}$/)
    const getEntry = first.find((e) => e.method === 'GET')!
    expect(getEntry.responseBytes).toBe(bytes.length)
    expect(getEntry.responseSha256).toBe(putEntry.requestSha256)

    // 第二次写入：已存在目录 MKCOL 返回 405 被容忍
    const mark = mock.mark()
    await store.put('a/b/d.rev', patternBytes(128, 10))
    const second = mock.since(mark)
    const mkcols2 = second.filter((e) => e.method === 'MKCOL')
    expect(mkcols2.map((e) => e.status)).toEqual([405, 405, 405])
    expect(second.find((e) => e.method === 'PUT')!.status).toBe(201)

    // list 逐层 Depth 1（多层目录）
    const mark2 = mock.mark()
    expect(await store.list('a/')).toEqual(['a/b/c.rev', 'a/b/d.rev'])
    const propfinds = mock.since(mark2).filter((e) => e.method === 'PROPFIND')
    expect(propfinds.map((e) => e.path)).toEqual([SYNC_ROOT, `${SYNC_ROOT}/a`, `${SYNC_ROOT}/a/b`])
    expect(propfinds.every((e) => e.depth === '1' && !e.depthInfinityViolation)).toBe(true)
    expect(mock.depthInfinityViolations).toBe(0)
  })

  it('O-06 GET 404/409 → null；DELETE 404 幂等、409 抛错；list 缺根 404/409 → []', async () => {
    const { mock, store, root } = await setup({ ancestorsNotFound: true }, { objectPath: 'no/dir/x.totpbackup' })
    expect(await store.list('')).toEqual([])
    const rootList = mock.log.find((e) => e.method === 'PROPFIND')!
    expect(rootList.status).toBe(409)
    expect(await store.get('missing')).toBeNull()
    expect(mock.log.find((e) => e.method === 'GET')!.status).toBe(409)

    const bytes = patternBytes(64, 3)
    await store.put('dir/one', bytes)
    expect(root).toBe('no/dir/x.totpbackup.sync')
    expect(await store.get('dir/missing')).toBeNull()
    expect(mock.log.filter((e) => e.method === 'GET').at(-1)!.status).toBe(404)

    const mark = mock.mark()
    await expect(store.delete('dir/missing')).resolves.toBeUndefined()
    expect(mock.since(mark).find((e) => e.method === 'DELETE')!.status).toBe(404)

    let err: unknown
    try {
      await store.delete('absent-dir/key')
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(CloudHttpError)
    expect((err as CloudHttpError).status).toBe(409)
    // list 前缀缺失 → []
    expect(await store.list('missing/')).toEqual([])
  })

  it('O-06 list 缺根 404（默认配置）→ []；无前缀目录时 list 也不报错', async () => {
    const { store } = await setup()
    expect(await store.list('')).toEqual([])
    expect(await store.list('refs/')).toEqual([])
    await store.put('refs/a.json', patternBytes(16, 1))
    expect(await store.list('missing/')).toEqual([])
  })

  // 注：hrefEncoding:'none' 仅作解析容错契约（简单 key 且规避字面 % 序列歧义），非通用等价契约。
  it('O-06 XML 变体：无前缀 / 根相对 / 原样 href / 无尾斜杠 / XML 实体与空格 key', async () => {
    const { store, mock } = await setup({
      xmlNamespacePrefix: '',
      hrefMode: 'path',
      hrefEncoding: 'none',
      trailingSlashCollections: false,
      etag: false,
    })
    const a = patternBytes(32, 1)
    const b = patternBytes(32, 2)
    await store.put('refs/a&b.json', a)
    await store.put('dir with space/file name.json', b)
    expect(await store.list('')).toEqual(['dir with space/file name.json', 'refs/a&b.json'])
    expect(await store.list('refs/')).toEqual(['refs/a&b.json'])
    expect(bytesEqual(await store.get('refs/a&b.json'), a)).toBe(true)
    expect(bytesEqual(await store.get('dir with space/file name.json'), b)).toBe(true)
    expect(mock.log.filter((e) => e.method === 'PROPFIND').every((e) => e.depth === '1')).toBe(true)
  })

  it('XML 解析边界：相对 href、非法百分号、实体、根外/缺 href/坏 URL 均不崩溃', async () => {
    const rootListXml = `<?xml version="1.0"?>
<multistatus xmlns="DAV:">
  <response><href>/totp-backup.totpbackup.sync/</href><propstat><prop><resourcetype><collection/></resourcetype></prop></propstat></response>
  <response><href>/</href><propstat><prop><resourcetype><collection/></resourcetype></prop></propstat></response>
  <response><href>rootrel.json</href><propstat><prop><resourcetype/></prop></propstat></response>
  <response><href>totp-backup.totpbackup.sync/relroot.json</href><propstat><prop><resourcetype/></prop></propstat></response>
  <response><href>/totp-backup.totpbackup.sync/refs/</href><propstat><prop><resourcetype><collection/></resourcetype></prop></propstat></response>
  <response><href>/totp-backup.totpbackup.sync/refs/a&amp;b.json</href><propstat><prop><resourcetype/></prop></propstat></response>
  <response><href>/totp-backup.totpbackup.sync/%zz.json</href><propstat><prop><resourcetype/></prop></propstat></response>
  <response><href>/totp-backup.totpbackup.sync/plain.json?x=1</href><propstat><prop><resourcetype/></prop></propstat></response>
  <response><href>http://[bad/x</href><propstat><prop><resourcetype/></prop></propstat></response>
  <response><href>/other/x.json</href><propstat><prop><resourcetype/></prop></propstat></response>
  <response><href>/totp-backup</href><propstat><prop><resourcetype/></prop></propstat></response>
  <response><href></href><propstat><prop><resourcetype/></prop></propstat></response>
  <response><propstat><prop><resourcetype/></prop></propstat></response>
  <response><href>/totp-backup.totpbackup.sync/refs/child.json</href><propstat><prop><resourcetype/></prop></propstat></response>
  <response><href>/totp-backup.totpbackup.sync/num&#38;dec.json</href><propstat><prop><resourcetype/></prop></propstat></response>
  <response><href>/totp-backup.totpbackup.sync/hex&#x26;ref.json</href><propstat><prop><resourcetype/></prop></propstat></response>
  <response><href>/totp-backup.totpbackup.sync/bad&#x110000;.json</href><propstat><prop><resourcetype/></prop></propstat></response>
  <response><href><![CDATA[/totp-backup.totpbackup.sync/cdata 名.json]]></href><propstat><prop><resourcetype/></prop></propstat></response>
  <response><href>/totp-backup.totpbackup.sync/nort/</href><propstat><prop></prop></propstat></response>
</multistatus>`
    const refsXml = `<d:multistatus xmlns:d="DAV:">
  <d:response><d:href>/totp-backup.totpbackup.sync/refs/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
  <d:response><d:href>rel.json</d:href><d:propstat><d:prop><d:resourcetype/></d:prop></d:propstat></d:response>
  <d:response><d:href>/totp-backup.totpbackup.sync/revisions/o.json</d:href><d:propstat><d:prop><d:resourcetype/></d:prop></d:propstat></d:response>
</d:multistatus>`
    // 缺失 resourcetype 的集合用 href 尾斜杠兜底识别，其子项缺失 resourcetype 且无尾斜杠→对象
    const nortXml = `<d:multistatus xmlns:d="DAV:">
  <d:response><d:href>/totp-backup.totpbackup.sync/nort/</d:href><d:propstat><d:prop></d:prop></d:propstat></d:response>
  <d:response><d:href>/totp-backup.totpbackup.sync/nort/f.json</d:href><d:propstat><d:prop></d:prop></d:propstat></d:response>
</d:multistatus>`
    const urls: string[] = []
    setCloudFetch(async (_label, url, init) => {
      urls.push(url)
      expect(init?.method).toBe('PROPFIND')
      expect((init?.headers as Record<string, string>).Depth).toBe('1')
      if (url.endsWith('/refs/')) return new Response(refsXml, { status: 207 })
      if (url.endsWith('/nort/')) return new Response(nortXml, { status: 207 })
      return new Response(rootListXml, { status: 207 })
    })
    const store = createWebdavSyncStore({ backend: 'webdav', serverUrl: 'https://dav.example.com', username: 'u', password: 'p' })
    const expected = [
      '%zz.json',
      // 非法数字字符引用保留原文本；其中字面 '#' 按 URI 片段分隔截断，key 为 'bad&'
      'bad&',
      'cdata 名.json',
      'hex&ref.json',
      'nort/f.json',
      'num&dec.json',
      'plain.json',
      'refs/a&b.json',
      'refs/child.json',
      'refs/rel.json',
      'relroot.json',
      'revisions/o.json',
      'rootrel.json',
    ]
    expect(await store.list('')).toEqual([...expected].sort())
    expect(urls).toEqual([
      'https://dav.example.com/totp-backup.totpbackup.sync/',
      'https://dav.example.com/totp-backup.totpbackup.sync/refs/',
      'https://dav.example.com/totp-backup.totpbackup.sync/nort/',
    ])
  })

  it('O-04/O-06 不发送条件头；Mock 配置拒绝条件头（412）时所有操作仍成功', async () => {
    const { mock, store } = await setup({ etag: false, rejectConditionalHeaders: true })
    const bytes = patternBytes(128, 5)
    await store.put('refs/x.json', bytes)
    expect(bytesEqual(await store.get('refs/x.json'), bytes)).toBe(true)
    expect(await store.list('refs/')).toEqual(['refs/x.json'])
    await store.delete('refs/x.json')
    for (const e of mock.log) expect(e.conditionalHeaders).toBeNull()
    expect(mock.log.some((e) => e.status === 412)).toBe(false)
  })
})

describe('WebDAV SyncStore 故障注入与调度（O-06/O-07）', () => {
  it('提交前注入 500：put 抛 CloudHttpError(500)，对象未落盘', async () => {
    const { mock, store, root } = await setup()
    const target = `${root}/refs/fail.json`
    const bytes = patternBytes(200, 1)
    const rule = mock.control.inject({ match: { method: 'PUT', path: target }, action: { type: 'status', status: 500, body: 'boom' } })
    let err: unknown
    try {
      await store.put('refs/fail.json', bytes)
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(CloudHttpError)
    expect((err as CloudHttpError).status).toBe(500)
    expect((err as Error).message).toContain('WebDAV 请求失败（HTTP 500）')
    expect(isAuthError(err)).toBe(false)
    expect(mock.readObject(target)).toBeNull()
    const putLog = mock.log.find((e) => e.method === 'PUT')!
    expect(putLog.committed).toBe(false)
    expect(putLog.status).toBe(500)
    expect(putLog.faultIds).toContain(rule.id)
    rule.dispose()
  })

  it('afterCommit 注入 500：对象已落盘但客户端收错；随后 get 可见', async () => {
    const { mock, store, root } = await setup()
    const target = `${root}/refs/after.json`
    const bytes = patternBytes(200, 2)
    mock.control.inject({ match: { method: 'PUT', path: target }, action: { type: 'status', status: 500, afterCommit: true } })
    await expect(store.put('refs/after.json', bytes)).rejects.toThrow('WebDAV 请求失败（HTTP 500）')
    expect(bytesEqual(mock.readObject(target), bytes)).toBe(true)
    const putLog = mock.log.find((e) => e.method === 'PUT')!
    expect(putLog.committed).toBe(true)
    expect(putLog.status).toBe(500)
    expect(bytesEqual(await store.get('refs/after.json'), bytes)).toBe(true)
  })

  it('afterCommit 断连：对象保留且 cloudFetch 报网络错误', async () => {
    const { mock, store, root } = await setup()
    const target = `${root}/refs/drop.json`
    const bytes = patternBytes(200, 3)
    mock.control.inject({
      match: { method: 'PUT', path: target, occurrence: 'every' },
      action: { type: 'dropConnection', afterCommit: true },
    })
    await expect(store.put('refs/drop.json', bytes)).rejects.toThrow('WebDAV 网络请求失败')
    expect(bytesEqual(mock.readObject(target), bytes)).toBe(true)
    const putLogs = mock.log.filter((e) => e.method === 'PUT' && e.committed)
    expect(putLogs.length).toBeGreaterThan(0)
    expect(putLogs.some((e) => e.dropped && e.status === 0 && e.responseSha256 === null)).toBe(true)
  })

  it('回读校验：截断 / 字节翻转 / 替换响应体 / 回读 404 均抛 云端校验失败', async () => {
    const { mock, store, root } = await setup()
    const bytes = patternBytes(64, 4)
    const cases: Array<[string, FaultAction]> = [
      ['trunc', { type: 'truncate', bytes: 8 }],
      ['flip', { type: 'flipByte', index: 3 }],
      ['replace', { type: 'replaceBody', bytes: 'other-content' }],
      ['missing', { type: 'status', status: 404 }],
    ]
    for (const [name, action] of cases) {
      const key = `verify/${name}.rev`
      const target = `${root}/${key}`
      const rule = mock.control.inject({ match: { method: 'GET', path: target, occurrence: 1 }, action })
      await expect(store.put(key, bytes), name).rejects.toThrow('云端校验失败：上传内容与回读不一致')
      expect(bytesEqual(mock.readObject(target), bytes), `${name} 对象仍已写入`).toBe(true)
      rule.dispose()
    }
  })

  it('barrier：PUT 在提交前挂起，放行后落盘', async () => {
    const { mock, store, root } = await setup()
    const key = 'refs/barrier.json'
    const target = `${root}/${key}`
    const bytes = patternBytes(100, 6)
    const barrier = mock.control.barrier({ match: { method: 'PUT', path: target }, count: 1, autoRelease: false })
    let settled = false
    const p = store.put(key, bytes).then((v) => {
      settled = true
      return v
    })
    await barrier.waitArrived()
    expect(barrier.arrived).toBe(1)
    await sleep(20)
    expect(settled).toBe(false)
    expect(mock.readObject(target)).toBeNull()
    barrier.releaseAll()
    await p
    expect(settled).toBe(true)
    expect(bytesEqual(mock.readObject(target), bytes)).toBe(true)
    barrier.dispose()
  })

  it('barrier：autoRelease 等齐 2 个并发 GET 一起放行；releaseNext 逐个放行', async () => {
    const { mock, store, root } = await setup()
    const key = 'refs/both.json'
    const target = `${root}/${key}`
    const bytes = patternBytes(80, 7)
    mock.seedObject(target, bytes)

    // autoRelease：两个都到达才一起放行
    let done = 0
    const barrier1 = mock.control.barrier({ match: { method: 'GET', path: target }, count: 2 })
    const p1 = store.get(key).then((v) => { done++; return v })
    await sleep(20)
    expect(done).toBe(0)
    const p2 = store.get(key).then((v) => { done++; return v })
    await barrier1.waitArrived()
    const both = await Promise.all([p1, p2])
    expect(done).toBe(2)
    expect(bytesEqual(both[0], bytes) && bytesEqual(both[1], bytes)).toBe(true)
    // 放行后到达的请求直接通过
    expect(bytesEqual(await store.get(key), bytes)).toBe(true)
    barrier1.dispose()

    // autoRelease=false：releaseNext 逐个放行
    let done2 = 0
    const barrier2 = mock.control.barrier({ match: { method: 'GET', path: target }, count: 2, autoRelease: false })
    const q1 = store.get(key).then((v) => { done2++; return v })
    const q2 = store.get(key).then((v) => { done2++; return v })
    await barrier2.waitArrived()
    expect(done2).toBe(0)
    barrier2.releaseNext()
    await Promise.race([q1, q2])
    expect(done2).toBe(1)
    barrier2.releaseNext()
    await Promise.all([q1, q2])
    expect(done2).toBe(2)
    barrier2.releaseAll()
    barrier2.releaseNext() // 空队列无副作用
    expect(bytesEqual(await store.get(key), bytes)).toBe(true)
    barrier2.dispose()
    barrier2.dispose() // 幂等
  })

  it('hang 故障挂起直至 release；delay 故障与 list 固定延迟生效', async () => {
    const { mock, store, root } = await setup({ listDelayMs: 40 })
    const key = 'refs/hang.json'
    const target = `${root}/${key}`
    const bytes = patternBytes(64, 8)
    mock.seedObject(target, bytes)

    const hang = mock.control.inject({ match: { method: 'GET', path: target }, action: { type: 'hang' } })
    let settled = false
    const p = store.get(key).then((v) => {
      settled = true
      return v
    })
    while (mock.inFlight === 0) await sleep(5)
    await sleep(10)
    expect(settled).toBe(false)
    hang.release()
    expect(bytesEqual(await p, bytes)).toBe(true)
    expect(settled).toBe(true)
    hang.dispose()

    const delay = mock.control.inject({ match: { method: 'GET', path: target }, action: { type: 'delay', ms: 30 } })
    const t0 = performance.now()
    expect(bytesEqual(await store.get(key), bytes)).toBe(true)
    expect(performance.now() - t0).toBeGreaterThanOrEqual(25)
    delay.dispose()

    const t1 = performance.now()
    await store.list('refs/')
    expect(performance.now() - t1).toBeGreaterThanOrEqual(30)
    mock.control.setListDelay(0)
    const t2 = performance.now()
    await store.list('refs/')
    expect(performance.now() - t2).toBeLessThan(30)
  })

  it('O-07 大量对象（>300）多层目录全量列出；hideFromList 延迟可见期间 get 仍可取', async () => {
    const { mock, store, root } = await setup()
    const seeded: string[] = []
    for (let i = 0; i < 310; i++) {
      const key = `bulk/d${i % 10}/sub${i % 3}/k${String(i).padStart(3, '0')}.rev`
      mock.seedObject(`${root}/${key}`, patternBytes(32, i + 1))
      seeded.push(key)
    }
    const hiddenKeys = ['bulk/d0/h1.rev', 'bulk/d1/sub1/h2.rev', 'bulk/d2/h3.rev']
    const hiddenBytes = new Map<string, Uint8Array>()
    for (let i = 0; i < hiddenKeys.length; i++) {
      const key = hiddenKeys[i]!
      const data = patternBytes(48, 500 + i)
      hiddenBytes.set(key, data)
      mock.control.inject({
        match: { method: 'PUT', path: `${root}/${key}` },
        action: { type: 'hideFromList', lists: 2 },
      })
      await store.put(key, data)
    }

    const visible1 = await store.list('bulk/')
    expect(visible1).toEqual([...seeded].sort())
    expect(visible1.length).toBe(310)
    // 隐藏期间 GET 可见（区分“看不到”与“不存在”）
    expect(bytesEqual(await store.get(hiddenKeys[0]!), hiddenBytes.get(hiddenKeys[0]!)!)).toBe(true)

    const visible2 = await store.list('bulk/')
    expect(visible2).toEqual([...seeded].sort())

    const visible3 = await store.list('bulk/')
    expect(visible3).toEqual([...seeded, ...hiddenKeys].sort())
    expect(visible3.length).toBe(313)
    expect(await store.list('bulk/d3/')).toEqual(seeded.filter((k) => k.startsWith('bulk/d3/')).sort())
    expect(await store.list('')).toEqual([...seeded, ...hiddenKeys].sort())
    const propfinds = mock.log.filter((e) => e.method === 'PROPFIND')
    expect(propfinds.length).toBeGreaterThan(100)
    expect(propfinds.every((e) => e.depth === '1' && !e.depthInfinityViolation)).toBe(true)
  })

  it('hideFromList 缺省无限隐藏直到 release；staleList 返回注入时刻快照', async () => {
    const { mock, store, root } = await setup()
    const a = patternBytes(32, 1)
    const b = patternBytes(32, 2)
    await store.put('a.json', a)
    const hide = mock.control.inject({
      match: { method: 'PUT', path: `${root}/hidden.json` },
      action: { type: 'hideFromList' },
    })
    await store.put('hidden.json', b)
    expect(await store.list('')).toEqual(['a.json'])
    expect(bytesEqual(await store.get('hidden.json'), b)).toBe(true)
    hide.release()
    expect(await store.list('')).toEqual(['a.json', 'hidden.json'])
    hide.dispose()

    const stale = mock.control.inject({ match: { method: 'PROPFIND', occurrence: 'every' }, action: { type: 'staleList' } })
    await store.put('c.json', patternBytes(32, 3))
    expect(await store.list('')).toEqual(['a.json', 'hidden.json'])
    expect(bytesEqual(await store.get('c.json'), patternBytes(32, 3))).toBe(true)
    stale.dispose()
    expect(await store.list('')).toEqual(['a.json', 'c.json', 'hidden.json'])
  })

  it('O-12 错误传播：401/403/503 经 CloudHttpError 带 status，isAuthError 可判', async () => {
    const { mock, store, cred, root } = await setup()
    const bad = createSyncStore({ ...cred, password: 'wrong' })
    const ops: Array<() => Promise<unknown>> = [
      () => bad.list(''),
      () => bad.get('x'),
      () => bad.delete('x'),
      () => bad.put('x', patternBytes(8, 1)),
    ]
    for (const op of ops) {
      let err: unknown
      try {
        await op()
      } catch (e) {
        err = e
      }
      expect(err).toBeInstanceOf(CloudHttpError)
      expect((err as CloudHttpError).status).toBe(401)
      expect(isAuthError(err)).toBe(true)
      expect((err as Error).message).toContain('WebDAV 请求失败（HTTP 401）')
    }
    expect(mock.log.every((e) => e.client === null && e.status === 401)).toBe(true)

    const forbid = mock.control.inject({ match: { method: 'PROPFIND' }, action: { type: 'status', status: 403 } })
    let err403: unknown
    try {
      await store.list('')
    } catch (e) {
      err403 = e
    }
    expect(err403).toBeInstanceOf(CloudHttpError)
    expect((err403 as CloudHttpError).status).toBe(403)
    expect(isAuthError(err403)).toBe(true)
    forbid.dispose()

    await store.put('x', patternBytes(8, 2))
    mock.control.inject({ match: { method: 'DELETE', path: `${root}/x` }, action: { type: 'status', status: 503 } })
    let err503: unknown
    try {
      await store.delete('x')
    } catch (e) {
      err503 = e
    }
    expect(err503).toBeInstanceOf(CloudHttpError)
    expect((err503 as CloudHttpError).status).toBe(503)
    expect(isAuthError(err503)).toBe(false)
    expect((err503 as Error).message).toContain('WebDAV 请求失败（HTTP 503）')
  })
})

describe('Mock WebDAV 自测（§3.1/§3.2）', () => {
  it('认证：多用户标记、401/畸形头、免认证模式', async () => {
    const mock = new MockWebdav({ users: { alice: 'a', bob: 'b' } })
    await mock.start()
    activeMocks.push(mock)
    const url = mock.url()
    const opt = await fetch(url, { method: 'OPTIONS', headers: { Authorization: basic('alice', 'a') } })
    expect(opt.status).toBe(200)
    expect(opt.headers.get('dav')).toContain('1')
    expect(opt.headers.get('allow')).toContain('PROPFIND')

    expect((await fetch(url, { method: 'OPTIONS' })).status).toBe(401)
    expect((await fetch(url, { method: 'OPTIONS', headers: { Authorization: basic('alice', 'wrong') } })).status).toBe(401)
    expect((await fetch(url, { method: 'OPTIONS', headers: { Authorization: `Basic ${btoa('nocolon')}` } })).status).toBe(401)
    const unauth = await fetch(url)
    expect(unauth.status).toBe(401)
    expect(unauth.headers.get('www-authenticate')).toContain('Basic')

    await fetch(`${url}/u.txt`, { method: 'PUT', headers: { Authorization: basic('alice', 'a') }, body: new Uint8Array([1]) })
    await fetch(`${url}/u.txt`, { method: 'GET', headers: { Authorization: basic('bob', 'b') } })
    expect(mock.log.at(-1)!.client).toBe('bob')
    expect(mock.log.find((e) => e.method === 'PUT')!.client).toBe('alice')

    await mock.close()
    await mock.close() // close 幂等

    const open = new MockWebdav({ users: {} })
    await open.start()
    activeMocks.push(open)
    const res = await fetch(`${open.url()}/none`)
    expect(res.status).toBe(404)
    expect(open.log[0]!.client).toBe('anonymous')
  })

  it('方法语义：MKCOL/PUT/GET/HEAD/PROPFIND Depth 0/1/无限、409/405、DELETE 集合递归、ETag 开关', async () => {
    const mock = new MockWebdav()
    await mock.start()
    activeMocks.push(mock)
    const h = { Authorization: basic('user', 'pass') }
    const url = mock.url()
    expect(mock.port()).toBeGreaterThan(0)
    await mock.start() // 已启动幂等

    expect((await fetch(`${url}/a`, { method: 'MKCOL', headers: h })).status).toBe(201)
    expect((await fetch(`${url}/a`, { method: 'MKCOL', headers: h })).status).toBe(405)
    expect((await fetch(`${url}/a/b`, { method: 'MKCOL', headers: h })).status).toBe(201)
    expect((await fetch(`${url}/missing/b`, { method: 'MKCOL', headers: h })).status).toBe(409)
    expect((await fetch(`${url}/a/b/f.bin`, { method: 'PUT', headers: h, body: new Uint8Array([1, 2, 3]) })).status).toBe(201)
    expect((await fetch(`${url}/a/b/f.bin`, { method: 'PUT', headers: h, body: new Uint8Array([4, 5]) })).status).toBe(204)
    expect((await fetch(`${url}/missing/f.bin`, { method: 'PUT', headers: h, body: new Uint8Array([1]) })).status).toBe(409)
    expect((await fetch(`${url}/a/b/f.bin`, { method: 'PUT', headers: h, body: new Uint8Array([6]) })).status).toBe(204)
    const got = await fetch(`${url}/a/b/f.bin`, { method: 'GET', headers: h })
    expect(got.status).toBe(200)
    expect(await got.arrayBuffer()).toEqual(new Uint8Array([6]).buffer)

    const head = await fetch(`${url}/a/b/f.bin`, { method: 'HEAD', headers: h })
    expect(head.status).toBe(200)
    expect(head.headers.get('content-length')).toBe('1')
    expect(await head.text()).toBe('')
    expect((await fetch(`${url}/a`, { method: 'GET', headers: h })).status).toBe(405)
    expect((await fetch(`${url}/nope`, { method: 'GET', headers: h })).status).toBe(404)
    expect((await fetch(`${url}/a`, { method: 'PUT', headers: h, body: new Uint8Array([1]) })).status).toBe(405)
    expect((await fetch(`${url}/a/b/f.bin`, { method: 'MKCOL', headers: h })).status).toBe(405)

    const depth0 = await (await fetch(`${url}/a/`, { method: 'PROPFIND', headers: { ...h, Depth: '0' } })).text()
    expect((depth0.match(/<D:response>/g) ?? []).length).toBe(1)
    expect(depth0).not.toContain('getetag')
    const rootXml = await (await fetch(`${url}/`, { method: 'PROPFIND', headers: { ...h, Depth: '1' } })).text()
    expect(rootXml).toContain(`<D:href>${url}/</D:href>`)
    expect(rootXml).toContain(`<D:href>${url}/a/</D:href>`)
    const depth1 = await (await fetch(`${url}/a/`, { method: 'PROPFIND', headers: { ...h, Depth: '1' } })).text()
    expect(depth1).toContain('/a/b/')
    expect(depth1).not.toContain('f.bin')
    expect((await fetch(`${url}/a/`, { method: 'PROPFIND', headers: { ...h } })).status).toBe(403)
    const inf = await fetch(`${url}/a/`, { method: 'PROPFIND', headers: { ...h, Depth: 'infinity' } })
    expect(inf.status).toBe(403)
    expect(mock.depthInfinityViolations).toBe(2)
    expect(mock.log.filter((e) => e.depthInfinityViolation).length).toBe(2)
    expect((await fetch(`${url}/missing`, { method: 'PROPFIND', headers: { ...h, Depth: '1' } })).status).toBe(404)

    // 畸形百分号路径不崩溃
    expect((await fetch(`${url}/bad%zz`, { method: 'GET', headers: h })).status).toBe(404)
    expect(mock.log.at(-1)!.path).toBe('bad%zz')

    // 删除集合递归
    expect((await fetch(`${url}/a`, { method: 'DELETE', headers: h })).status).toBe(204)
    expect((await fetch(`${url}/a/b/f.bin`, { method: 'GET', headers: h })).status).toBe(404)
    expect(mock.collections.has('a')).toBe(false)
    expect(mock.collections.has('a/b')).toBe(false)

    // ETag 开关 + autoCreateParents：开关打开后返回 getetag/ETag
    mock.setOptions({ etag: true, autoCreateParents: true })
    const put2 = await fetch(`${url}/new/deep/g.bin`, { method: 'PUT', headers: h, body: new Uint8Array([7, 8]) })
    expect(put2.status).toBe(201)
    expect(put2.headers.get('etag')).toMatch(/^"[0-9a-f]{64}"$/)
    const get2 = await fetch(`${url}/new/deep/g.bin`, { method: 'GET', headers: h })
    expect(get2.headers.get('etag')).toMatch(/^"[0-9a-f]{64}"$/)
    const pf = await (await fetch(`${url}/new/deep/`, { method: 'PROPFIND', headers: { ...h, Depth: '1' } })).text()
    expect(pf).toContain('<D:getetag>')
    expect(pf).toContain('<D:getcontentlength>2</D:getcontentlength>')
  })

  it('条件头：记录 If-Match/If-None-Match，配置拒绝时返回 412；规则可拒绝条件头', async () => {
    const mock = new MockWebdav({ rejectConditionalHeaders: true })
    await mock.start()
    activeMocks.push(mock)
    const h = { Authorization: basic('user', 'pass') }
    const url = mock.url()
    await fetch(`${url}/f`, { method: 'PUT', headers: h, body: new Uint8Array([1]) })
    const both = await fetch(`${url}/f`, { method: 'PUT', headers: { ...h, 'If-Match': '"a"', 'If-None-Match': '"b"' }, body: new Uint8Array([2]) })
    expect(both.status).toBe(412)
    expect(mock.log.at(-1)!.conditionalHeaders).toEqual({ ifMatch: '"a"', ifNoneMatch: '"b"' })
    const onlyNone = await fetch(`${url}/f`, { method: 'GET', headers: { ...h, 'If-None-Match': '"c"' } })
    expect(onlyNone.status).toBe(412)
    expect(mock.log.at(-1)!.conditionalHeaders).toEqual({ ifNoneMatch: '"c"' })

    mock.setOptions({ rejectConditionalHeaders: false })
    const rule = mock.control.inject({ match: { method: 'GET', path: 'f', hasConditionalHeader: true }, action: { type: 'rejectConditionalHeader' } })
    expect((await fetch(`${url}/f`, { method: 'GET', headers: h })).status).toBe(200)
    expect((await fetch(`${url}/f`, { method: 'GET', headers: { ...h, 'If-Match': '"x"' } })).status).toBe(412)
    rule.dispose()
  })

  it('管理面：seed/read/list/delete/corrupt/snapshot/restore/resetLog/mark/since/hidden/waitIdle', async () => {
    const mock = new MockWebdav()
    await mock.start()
    activeMocks.push(mock)
    const h = { Authorization: basic('user', 'pass') }
    const url = mock.url()

    mock.seedObject('a/b/c.txt', 'hello')
    expect(new TextDecoder().decode(mock.readObject('a/b/c.txt')!)).toBe('hello')
    expect(mock.readObject('a/b/none')).toBeNull()
    expect(mock.listKeys()).toEqual(['a/b/c.txt'])
    expect(mock.listKeys('a/')).toEqual(['a/b/c.txt'])
    expect(mock.listKeys('a')).toEqual(['a/b/c.txt'])
    expect(mock.listKeys('a/b/c.txt')).toEqual(['a/b/c.txt'])
    expect(mock.listKeys('z/')).toEqual([])

    mock.hideFromList('a/b/c.txt', 1)
    expect(mock.listKeys('a/')).toEqual([])
    expect(mock.listKeys('a/', { includeHidden: true })).toEqual(['a/b/c.txt'])
    // PROPFIND Depth 1 消耗一次隐藏计数
    const pf1 = await (await fetch(`${url}/a/b/`, { method: 'PROPFIND', headers: { ...h, Depth: '1' } })).text()
    expect(pf1).not.toContain('c.txt')
    const pf2 = await (await fetch(`${url}/a/b/`, { method: 'PROPFIND', headers: { ...h, Depth: '1' } })).text()
    expect(pf2).toContain('c.txt')
    mock.hideFromList('a/b/c.txt')
    expect(mock.listKeys('a/')).toEqual([])
    mock.clearHidden()
    expect(mock.listKeys('a/')).toEqual(['a/b/c.txt'])

    const snap = mock.snapshot()
    mock.corruptObject('a/b/c.txt', (d) => { d[0] = 0; return d })
    expect(mock.readObject('a/b/c.txt')![0]).toBe(0)
    expect(() => mock.corruptObject('missing', (d) => d)).toThrow('对象不存在')
    mock.restore(snap)
    expect(new TextDecoder().decode(mock.readObject('a/b/c.txt')!)).toBe('hello')

    const mark = mock.mark()
    await fetch(`${url}/a/b/c.txt`, { method: 'GET', headers: h })
    expect(mock.since(mark).length).toBe(1)
    expect(mock.since(mark)[0]!.method).toBe('GET')
    expect(mock.since(mark)[0]!.responseBytes).toBe(5)
    mock.resetLog()
    expect(mock.log).toEqual([])
    mock.deleteObject('a/b/c.txt')
    expect(mock.readObject('a/b/c.txt')).toBeNull()

    // resetLog 只清日志，不静默清空 violations/revisionHashes（需显式 resetMonitor）
    await fetch(`${url}/revisions`, { method: 'MKCOL', headers: h })
    await fetch(`${url}/revisions/r-imm.rev`, { method: 'PUT', headers: h, body: new Uint8Array([1]) })
    await fetch(`${url}/revisions/r-imm.rev`, { method: 'PUT', headers: h, body: new Uint8Array([2]) })
    expect(mock.violations.some((v) => v.type === 'revision-immutable')).toBe(true)
    expect(mock.revisionHashes.size).toBeGreaterThan(0)
    mock.resetLog()
    expect(mock.log).toEqual([])
    expect(mock.violations.some((v) => v.type === 'revision-immutable')).toBe(true)
    expect(mock.revisionHashes.size).toBeGreaterThan(0)
    mock.resetMonitor()
    expect(mock.violations).toEqual([])
    expect(mock.revisionHashes.size).toBe(0)

    // waitIdle 在有挂起请求时等待
    const barrier = mock.control.barrier({ match: { method: 'GET', path: 'held' }, count: 1, autoRelease: false })
    const pending = fetch(`${url}/held`, { headers: h })
    await barrier.waitArrived()
    let idle = false
    const idleP = mock.waitIdle().then(() => { idle = true })
    await sleep(10)
    expect(idle).toBe(false)
    barrier.releaseAll()
    await idleP
    expect(idle).toBe(true)
    expect((await pending).status).toBe(404)
    expect(await mock.waitIdle()).toBeUndefined()
  })

  it('故障匹配与 occurrence：method 数组/正则/client/predicate/通配/别名/次数区间', async () => {
    const mock = new MockWebdav({ users: { alice: 'a', bob: 'b' } })
    await mock.start()
    activeMocks.push(mock)
    const url = mock.url()
    const alice = { Authorization: basic('alice', 'a') }
    const bob = { Authorization: basic('bob', 'b') }
    mock.seedObject('f', 'v')
    mock.seedObject('wfile', 'w')
    mock.seedObject('dir/x', 'x')

    const r1 = mock.control.inject({
      match: {
        method: ['GET', 'HEAD'],
        path: /^f$/,
        client: 'bob',
        predicate: (e) => e.method === 'GET',
      },
      action: { type: 'status', status: 500 },
    })
    expect((await fetch(`${url}/f`, { headers: alice })).status).toBe(200)
    expect((await fetch(`${url}/f`, { method: 'HEAD', headers: bob })).status).toBe(200)
    expect((await fetch(`${url}/f`, { headers: bob })).status).toBe(500)
    r1.dispose()

    const wild = mock.control.inject({ match: { pathPattern: 'w*', method: 'GET' }, action: { type: 'status', status: 503 } })
    expect((await fetch(`${url}/wfile`, { headers: alice })).status).toBe(503)
    wild.dispose()
    const slash = mock.control.inject({ match: { path: 'dir/', method: 'PROPFIND' }, action: { type: 'status', status: 507 } })
    expect((await fetch(`${url}/dir/x`, { method: 'PROPFIND', headers: { ...alice, Depth: '0' } })).status).toBe(507)
    slash.dispose()

    const occ = mock.control.inject({ match: { method: 'GET', path: 'f', occurrence: { from: 2 } }, action: { type: 'status', status: 500 } })
    const seq: number[] = []
    for (let i = 0; i < 3; i++) seq.push((await fetch(`${url}/f`, { headers: alice })).status)
    expect(seq).toEqual([200, 500, 500])
    occ.dispose()
    const occ2 = mock.control.inject({ match: { method: 'GET', path: 'f', occurrence: { to: 1 } }, action: { type: 'status', status: 500 } })
    expect((await fetch(`${url}/f`, { headers: alice })).status).toBe(500)
    expect((await fetch(`${url}/f`, { headers: alice })).status).toBe(200)
    occ2.dispose()
    const num = mock.control.inject({ match: { method: 'GET', path: 'f', occurrence: 2 }, action: { type: 'status', status: 500 } })
    expect((await fetch(`${url}/f`, { headers: alice })).status).toBe(200)
    expect((await fetch(`${url}/f`, { headers: alice })).status).toBe(500)
    expect((await fetch(`${url}/f`, { headers: alice })).status).toBe(200)
    num.dispose()
    const every = mock.control.inject({ match: { method: 'GET', path: 'f', occurrence: 'every' }, action: { type: 'status', status: 500 } })
    expect((await fetch(`${url}/f`, { headers: alice })).status).toBe(500)
    expect((await fetch(`${url}/f`, { headers: alice })).status).toBe(500)
    expect(every.id).toBeGreaterThan(0)
    mock.control.clearFaults()
    expect((await fetch(`${url}/f`, { headers: alice })).status).toBe(200)
  })

  it('onLog 回调与 truncate/flipByte/replaceBody/空体 flip 语义', async () => {
    const logged: RequestLogEntry[] = []
    const mock = new MockWebdav({ onLog: (e) => logged.push(e) })
    await mock.start()
    activeMocks.push(mock)
    const h = { Authorization: basic('user', 'pass') }
    const url = mock.url()
    mock.seedObject('e', new Uint8Array())
    mock.seedObject('t', 'hello world')

    await fetch(`${url}/e`, { headers: h })
    await fetch(`${url}/t`, { headers: h })
    expect(logged.length).toBe(2)
    expect(logged[0]!.seq).toBeLessThan(logged[1]!.seq)
    expect(logged[1]!.responseBytes).toBe(11)

    const trunc = mock.control.inject({ match: { method: 'GET', path: 't' }, action: { type: 'truncate', bytes: 4 } })
    expect(await (await fetch(`${url}/t`, { headers: h })).text()).toBe('hell')
    trunc.dispose()
    const flip = mock.control.inject({ match: { method: 'GET', path: 't' }, action: { type: 'flipByte', index: -1 } })
    const flipped = new Uint8Array(await (await fetch(`${url}/t`, { headers: h })).arrayBuffer())
    expect(flipped[0]).toBe('h'.charCodeAt(0))
    expect(flipped[10]).toBe('d'.charCodeAt(0) ^ 0xff)
    flip.dispose()
    const flipEmpty = mock.control.inject({ match: { method: 'GET', path: 'e' }, action: { type: 'flipByte', index: 0 } })
    expect((await fetch(`${url}/e`, { headers: h })).status).toBe(200)
    flipEmpty.dispose()
    const replace = mock.control.inject({ match: { method: 'GET', path: 't' }, action: { type: 'replaceBody', bytes: 'zz' } })
    expect(await (await fetch(`${url}/t`, { headers: h })).text()).toBe('zz')
    replace.dispose()
    const replaceBin = mock.control.inject({ match: { method: 'GET', path: 't' }, action: { type: 'replaceBody', bytes: new Uint8Array([65]) } })
    expect(await (await fetch(`${url}/t`, { headers: h })).text()).toBe('A')
    replaceBin.dispose()
  })
})

describe('Mock WebDAV 补齐能力（§3.1/§3.2）与断言 helper', () => {
  it('schedule：确定性调度表按声明顺序放行并发请求，支持依赖与 releaseAll', async () => {
    const mock = new MockWebdav()
    await mock.start()
    activeMocks.push(mock)
    const h = { Authorization: basic('user', 'pass') }
    const url = mock.url()
    mock.seedObject('a', 'A')
    mock.seedObject('b', 'B')
    mock.seedObject('c', 'C')
    mock.seedObject('d', 'D')

    const sched = mock.control.schedule([
      { match: { method: 'GET', path: 'a' } },
      { match: { method: 'GET', path: 'b' } },
    ])
    let doneA = false
    let doneB = false
    const pB = fetch(`${url}/b`, { headers: h }).then(async (r) => { const text = await r.text(); doneB = true; return text })
    while (sched.arrived[1]! < 1) await sleep(2)
    const pA = fetch(`${url}/a`, { headers: h }).then(async (r) => { const text = await r.text(); doneA = true; return text })
    await sched.waitArrived()
    await sched.waitArrived() // 已到达时立即 resolve
    await sleep(10)
    expect(doneA).toBe(false)
    expect(doneB).toBe(false)
    expect(sched.releaseNext()).toBe(true)
    expect(await pA).toBe('A')
    await sleep(10)
    expect(doneA).toBe(true)
    expect(doneB).toBe(false)
    expect(sched.releaseNext()).toBe(true)
    expect(await pB).toBe('B')
    expect(sched.releaseNext()).toBe(false)
    expect(sched.release(5)).toBe(false)
    expect(sched.release(0)).toBe(false)
    sched.dispose()
    sched.dispose()

    const sched2 = mock.control.schedule([
      { match: { method: 'GET', path: 'c' } },
      { match: { method: 'GET', path: 'd' }, releaseAfter: 0 },
    ])
    const pD = fetch(`${url}/d`, { headers: h }).then(async (r) => r.text())
    const pC = fetch(`${url}/c`, { headers: h }).then(async (r) => r.text())
    await sched2.waitArrived()
    expect(sched2.release(1)).toBe(false)
    expect(sched2.releaseNext()).toBe(true)
    expect(await pC).toBe('C')
    expect(sched2.release(1)).toBe(true)
    expect(await pD).toBe('D')
    sched2.releaseAll()
    expect(await (await fetch(`${url}/c`, { headers: h })).text()).toBe('C')
    sched2.dispose()
  })

  it('hook.onRequest/onCommit：请求观察、提交后异步阻塞响应、失败不触发 onCommit', async () => {
    const mock = new MockWebdav()
    await mock.start()
    activeMocks.push(mock)
    const h = { Authorization: basic('user', 'pass') }
    const url = mock.url()
    const seen: Array<{ method: string; path: string; body: string }> = []
    const committed: Array<{ method: string; path: string; seq: number }> = []
    let blockPut = false
    let releaseCommit: (() => void) | null = null
    mock.setHooks({
      onRequest: (entry, body) => {
        seen.push({ method: entry.method, path: entry.path, body: new TextDecoder().decode(body) })
      },
      onCommit: async (entry) => {
        committed.push({ method: entry.method, path: entry.path, seq: entry.seq })
        if (blockPut && entry.method === 'PUT') {
          await new Promise<void>((resolve) => { releaseCommit = resolve })
        }
      },
    })
    expect((await fetch(`${url}/a`, { method: 'MKCOL', headers: h })).status).toBe(201)
    blockPut = true
    let putDone = false
    const pPut = fetch(`${url}/a/f`, { method: 'PUT', headers: h, body: 'hello' }).then((r) => { putDone = true; return r.status })
    while (releaseCommit === null) await sleep(2)
    await sleep(10)
    expect(putDone).toBe(false)
    expect(committed.some((c) => c.method === 'PUT' && c.path === 'a/f')).toBe(true)
    expect(new TextDecoder().decode(mock.readObject('a/f')!)).toBe('hello')
    const resume = releaseCommit as unknown as () => void
    resume()
    expect(await pPut).toBe(201)
    expect(putDone).toBe(true)
    blockPut = false

    mock.control.inject({ match: { method: 'PUT', path: 'a/g' }, action: { type: 'status', status: 500 } })
    expect((await fetch(`${url}/a/g`, { method: 'PUT', headers: h, body: 'x' })).status).toBe(500)
    await fetch(`${url}/a/f`, { headers: h })
    expect(committed.some((c) => c.path === 'a/g')).toBe(false)
    expect(seen.find((s) => s.method === 'PUT' && s.path === 'a/f')!.body).toBe('hello')
    expect(seen.map((s) => s.method)).toEqual(expect.arrayContaining(['MKCOL', 'PUT', 'GET']))

    mock.setHooks({ onRequest: () => { throw new Error('hook boom') } })
    const errRes = await fetch(`${url}/a/f`, { headers: h })
    expect(errRes.status).toBe(500)
    expect(mock.log.at(-1)!.status).toBe(500)
  })

  it('违规监控：条件头/无限深度/修订不可变/受保护 DELETE 记录，断言 helper 可检出', async () => {
    const mock = new MockWebdav()
    await mock.start()
    activeMocks.push(mock)
    const h = { Authorization: basic('user', 'pass') }
    const url = mock.url()
    expectNoViolations(mock)
    await fetch(`${url}/d`, { method: 'MKCOL', headers: h })
    await fetch(`${url}/d/keep`, { method: 'PUT', headers: h, body: 'v1' })
    expectNoConditionalHeaders(mock.log)
    expectNoDepthInfinity(mock.log)
    expectNoViolations(mock)

    await fetch(`${url}/d/keep`, { headers: { ...h, 'If-Match': '"x"' } })
    await fetch(`${url}/d/`, { method: 'PROPFIND', headers: { ...h, Depth: 'infinity' } })
    await fetch(`${url}/revisions`, { method: 'MKCOL', headers: h })
    await fetch(`${url}/revisions/r1.rev`, { method: 'PUT', headers: h, body: 'one' })
    await fetch(`${url}/revisions/r1.rev`, { method: 'PUT', headers: h, body: 'one' })
    await fetch(`${url}/revisions/r1.rev`, { method: 'PUT', headers: h, body: 'two' })
    expect(mock.violations.map((v) => v.type)).toEqual(['conditional-header', 'depth-infinity', 'revision-immutable'])
    expect(() => expectNoViolations(mock)).toThrow()
    expect(() => expectNoConditionalHeaders(mock.log)).toThrow()
    expect(() => expectNoDepthInfinity(mock.log)).toThrow()
    expect(() => expectRevisionImmutable(mock.log)).toThrow()

    await fetch(`${url}/revisions/r2.rev`, { method: 'PUT', headers: h, body: 'same' })
    await fetch(`${url}/revisions/r2.rev`, { method: 'PUT', headers: h, body: 'same' })
    expect(mock.violations.filter((v) => v.type === 'revision-immutable').length).toBe(1)
    const r2Log = mock.log.filter((e) => /revisions\/r2\.rev$/.test(e.path))
    expect(() => expectRevisionImmutable(r2Log)).toThrow()
    expect(() => expectRevisionImmutable(r2Log, { allowIdenticalRetry: true })).not.toThrow()

    const unprotect = mock.control.protectDeletes({ method: 'DELETE', path: /revisions\/r1\.rev$/ }, '保护当前头修订')
    expect((await fetch(`${url}/revisions/r1.rev`, { method: 'DELETE', headers: h })).status).toBe(204)
    expect(mock.violations.at(-1)).toMatchObject({ type: 'protected-delete', detail: '保护当前头修订' })
    const countBefore = mock.violations.length
    expect((await fetch(`${url}/d/nonexistent`, { method: 'DELETE', headers: h })).status).toBe(404)
    expect(mock.violations.length).toBe(countBefore)
    unprotect()
    await fetch(`${url}/revisions/r1.rev`, { method: 'DELETE', headers: h })
    expect(mock.violations.length).toBe(countBefore)
    mock.control.clearProtections()
    mock.clearViolations()
    expectNoViolations(mock)
    mock.resetLog()
    expectNoViolations(mock)
  })

  it('断言 helper：expectZeroWrite / expectPutCounts / putCounts', async () => {
    const { mock, store, root } = await setup()
    const mark = mock.mark()
    expect(await store.list('')).toEqual([])
    expect(await store.get('missing')).toBeNull()
    expectZeroWrite(mock, mark)
    expectZeroWrite(mock.log, mark)

    await store.put('refs/a.json', patternBytes(16, 1))
    await store.put('revisions/r1.rev', patternBytes(16, 2))
    await store.put('revisions/r2.rev', patternBytes(16, 3))
    expect(() => expectZeroWrite(mock, mark)).toThrow()
    const listMark = mock.mark()
    await store.list('refs/')
    expectZeroWrite(mock.log, listMark)
    expectPutCounts(mock, /\/revisions\//, 1)
    expectPutCounts(mock, `${root}/revisions/r1.rev`, 1)
    expect(putCounts(mock.log, `${root}/revisions/r1.rev`)).toEqual({ [`${root}/revisions/r1.rev`]: 1 })
    expectPutCounts(mock, /\/revisions\//, {
      [`${root}/revisions/r1.rev`]: 1,
      [`${root}/revisions/r2.rev`]: 1,
    })
    expect(() => expectPutCounts(mock, /\/revisions\//, 2)).toThrow()
    await store.put('revisions/r1.rev', patternBytes(16, 4))
    expectPutCounts(mock, `${root}/revisions/r1.rev`, 2)
    expect(mock.violations.some((v) => v.type === 'revision-immutable')).toBe(true)
    // 零匹配不再真空通过：显式期望次数/映射时必须至少匹配到一次 PUT
    expect(() => expectPutCounts(mock, /\/no-such-prefix\//, 1)).toThrow()
    expect(() => expectPutCounts(mock, /\/no-such-prefix\//, {})).toThrow()
    // 带 g/y 标志的正则不因 lastIndex 残留漏匹配
    expect(putCounts(mock.log, /\/revisions\//g)).toEqual({
      [`${root}/revisions/r1.rev`]: 2,
      [`${root}/revisions/r2.rev`]: 1,
    })
    expect(putCounts(mock.log, /\/revisions\//y)).toEqual({
      [`${root}/revisions/r1.rev`]: 2,
      [`${root}/revisions/r2.rev`]: 1,
    })
  })

  it('删除-列出竞争：父目录 PROPFIND 返回删除前快照一次，GET 仍 404', async () => {
    const { mock, store, root } = await setup()
    await store.put('del/keep', patternBytes(32, 1))
    await store.put('del/gone', patternBytes(32, 2))
    await store.put('del/gone2', patternBytes(32, 3))
    mock.control.raceDeleteWithList(`${root}/del/gone`)
    await store.delete('del/gone')
    expect(await store.get('del/gone')).toBeNull()
    const mark = mock.mark()
    expect(await store.list('del/')).toEqual(['del/gone', 'del/gone2', 'del/keep'].sort())
    const raceEntries = mock.since(mark).filter((e) => e.deleteListRace)
    expect(raceEntries.length).toBe(1)
    expect(raceEntries[0]!.path).toBe(`${root}/del`)
    expect(await store.list('del/')).toEqual(['del/gone2', 'del/keep'])

    mock.control.raceDeleteWithList()
    await store.delete('del/gone2')
    expect(await store.list('del/')).toEqual(['del/gone2', 'del/keep'])
    expect(await store.list('del/')).toEqual(['del/keep'])
  })

  it('hideFromList 时间窗口：到期前不可列（GET 可见），到期后/规则 durationMs 自动可见（确定性时钟，无 sleep）', async () => {
    let nowMs = 1000
    const { mock, store, root } = await setup({ now: () => nowMs })
    await store.put('h/admin.json', patternBytes(16, 1))
    mock.control.hideFromList(`${root}/h/admin.json`, { durationMs: 60 })
    expect(await store.list('h/')).toEqual([])
    expect(bytesEqual(await store.get('h/admin.json'), patternBytes(16, 1))).toBe(true)
    // 到期边界前仍隐藏（expiresAt=1060；1059 未到期）
    nowMs += 59
    expect(await store.list('h/')).toEqual([])
    nowMs += 1
    expect(await store.list('h/')).toEqual(['h/admin.json'])

    mock.control.inject({ match: { method: 'PUT', path: `${root}/h/rule.json` }, action: { type: 'hideFromList', durationMs: 60 } })
    await store.put('h/rule.json', patternBytes(16, 2))
    expect(await store.list('h/')).toEqual(['h/admin.json'])
    expect(bytesEqual(await store.get('h/rule.json'), patternBytes(16, 2))).toBe(true)
    nowMs += 59
    expect(await store.list('h/')).toEqual(['h/admin.json'])
    nowMs += 1
    expect(await store.list('h/')).toEqual(['h/admin.json', 'h/rule.json'])
  })

  it('持久目录模式：写入落盘，重启（新实例）自动加载；删除同样持久', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mock-webdav-persist-'))
    try {
      const stateFile = join(dir, 'mock-webdav-state.json')
      const h = { Authorization: basic('user', 'pass') }
      const m1 = new MockWebdav({ persistDir: dir })
      await m1.start()
      activeMocks.push(m1)
      expect(existsSync(stateFile)).toBe(false)
      await fetch(`${m1.url()}/c`, { method: 'MKCOL', headers: h })
      await fetch(`${m1.url()}/c/f.bin`, { method: 'PUT', headers: h, body: new Uint8Array([1, 2, 3]) })
      expect(existsSync(stateFile)).toBe(true)
      await m1.close()

      const m2 = new MockWebdav({ persistDir: dir })
      await m2.start()
      activeMocks.push(m2)
      const got = await fetch(`${m2.url()}/c/f.bin`, { headers: h })
      expect(got.status).toBe(200)
      expect(Array.from(new Uint8Array(await got.arrayBuffer()))).toEqual([1, 2, 3])
      expect((await fetch(`${m2.url()}/c/f.bin`, { method: 'DELETE', headers: h })).status).toBe(204)
      await m2.close()

      const m3 = new MockWebdav({ persistDir: dir })
      await m3.start()
      activeMocks.push(m3)
      expect((await fetch(`${m3.url()}/c/f.bin`, { headers: h })).status).toBe(404)
      expect((await fetch(`${m3.url()}/c/`, { method: 'PROPFIND', headers: { ...h, Depth: '1' } })).status).toBe(207)
      await m3.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Mock 边角：父路径已是对象、clearFaults 不误清 hidden、restore 保留 ruleId、DELETE / 405、OPTIONS DAV:1', async () => {
    const mock = new MockWebdav()
    await mock.start()
    activeMocks.push(mock)
    const h = { Authorization: basic('user', 'pass') }
    const url = mock.url()

    const opt = await fetch(url, { method: 'OPTIONS', headers: h })
    expect(opt.headers.get('dav')).toBe('1')
    expect(opt.headers.get('allow')).not.toContain('LOCK')

    mock.seedObject('obj', 'x')
    expect(() => mock.seedObject('obj/child', 'y')).toThrow('父路径已是对象')
    expect(mock.readObject('obj/child')).toBeNull()
    expect(mock.collections.has('obj')).toBe(false)
    expect((await fetch(`${url}/obj/child`, { method: 'MKCOL', headers: h })).status).toBe(409)
    mock.setOptions({ autoCreateParents: true })
    expect((await fetch(`${url}/obj/auto`, { method: 'PUT', headers: h, body: 'z' })).status).toBe(409)
    mock.setOptions({ autoCreateParents: false })

    expect((await fetch(`${url}/`, { method: 'DELETE', headers: h })).status).toBe(405)
    expect(mock.collections.has('')).toBe(true)
    expect(new TextDecoder().decode(mock.readObject('obj')!)).toBe('x')

    mock.seedObject('keep', 'k')
    mock.seedObject('rule-h', 'r')
    mock.hideFromList('keep', 5)
    const rule = mock.control.inject({ match: { method: 'PUT', path: 'rule-h' }, action: { type: 'hideFromList' } })
    await fetch(`${url}/rule-h`, { method: 'PUT', headers: h, body: 'r2' })
    expect(mock.listKeys()).not.toContain('keep')
    expect(mock.listKeys()).not.toContain('rule-h')
    mock.control.clearFaults()
    expect(mock.listKeys()).not.toContain('keep')
    expect(mock.listKeys()).toContain('rule-h')
    rule.dispose()

    mock.clearHidden()
    mock.seedObject('rh2', 'v')
    const rule2 = mock.control.inject({ match: { method: 'PUT', path: 'rh2' }, action: { type: 'hideFromList' } })
    await fetch(`${url}/rh2`, { method: 'PUT', headers: h, body: 'v2' })
    expect(mock.listKeys()).not.toContain('rh2')
    const snap = mock.snapshot()
    mock.clearHidden()
    expect(mock.listKeys()).toContain('rh2')
    mock.restore(snap)
    expect(mock.listKeys()).not.toContain('rh2')
    rule2.release()
    expect(mock.listKeys()).toContain('rh2')
    rule2.dispose()
  })
})
