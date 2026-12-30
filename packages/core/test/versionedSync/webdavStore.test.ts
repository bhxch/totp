// packages/core/test/versionedSync/webdavStore.test.ts
// Task 6：SyncStore 工厂 + WebDAV 适配器契约（O-01..O-07）与 Mock WebDAV 自测。
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { MockWebdav } from './helpers/mockWebdav'
import type { FaultAction, MockWebdavOptions, RequestLogEntry } from './helpers/mockWebdav'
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

function runWebdavContract(opts: MockWebdavOptions, credOver: Partial<WebdavCred> = {}): void {
  const server = new MockWebdav(opts)
  contractServers.push(server)
  let cred: WebdavCred
  runStoreContract(() => createSyncStore(cred), {
    async beforeEach() {
      await server.start()
      server.objects.clear()
      server.collections = new Set([''])
      server.hidden.clear()
      server.control.clearFaults()
      server.resetLog()
      cred = webdavCred(server, credOver)
    },
    assertWire() {
      expect(server.log.length).toBeGreaterThan(0)
      for (const e of server.log) {
        expect(e.conditionalHeaders, `${e.method} ${e.path} 不得携带条件头`).toBeNull()
        if (e.method === 'PROPFIND') {
          expect(e.depth, `PROPFIND ${e.path} 必须 Depth:1`).toBe('1')
          expect(e.depthInfinityViolation).toBe(false)
        }
      }
      expect(server.depthInfinityViolations).toBe(0)
    },
  })
}

// 契约套件：默认配置（D 前缀 / 绝对 href / 百分号编码 / 尾斜杠 / 无 ETag / 拒条件头）。
runWebdavContract({
  xmlNamespacePrefix: 'D',
  hrefMode: 'absolute',
  hrefEncoding: 'percent',
  trailingSlashCollections: true,
  etag: false,
  rejectConditionalHeaders: true,
})
// 契约套件：变体配置（无前缀 / 根相对 href / 无尾斜杠 / 多级 objectPath / 父缺失 409）。
runWebdavContract({
  xmlNamespacePrefix: '',
  hrefMode: 'path',
  hrefEncoding: 'percent',
  trailingSlashCollections: false,
  etag: false,
  rejectConditionalHeaders: true,
  ancestorsNotFound: true,
}, { objectPath: 'nested/dir/totp-backup.totpbackup' })

describe('SyncStore 工厂、同步根与 provider 白名单', () => {
  const base: WebdavCred = { backend: 'webdav', serverUrl: 'https://dav.example.com', username: 'u', password: 'p' }

  it('resolveSyncRoot = resolveObjectPath + .sync（根、多级、尾斜杠、非法路径透传）', () => {
    expect(resolveSyncRoot(base)).toBe('totp-backup.totpbackup.sync')
    expect(resolveSyncRoot({ ...base, objectPath: 'dir/sub/x.totpbackup' })).toBe('dir/sub/x.totpbackup.sync')
    expect(resolveSyncRoot({ ...base, objectPath: 'nested/' })).toBe('nested/totp-backup.totpbackup.sync')
    expect(resolveSyncRoot({ ...base, objectPath: '/a//b/x.totpbackup' })).toBe('a/b/x.totpbackup.sync')
    expect(() => resolveSyncRoot({ ...base, objectPath: '../x' })).toThrow('云端路径不允许相对段')
  })

  it('createSyncStore：webdav 返回适配器；其余 provider 抛 同步适配器尚未实现', () => {
    const store = createSyncStore(base)
    expect(typeof store.list).toBe('function')
    expect(typeof store.get).toBe('function')
    expect(typeof store.put).toBe('function')
    expect(typeof store.delete).toBe('function')

    const unsupported: CloudCred[] = [
      { backend: 's3', region: 'us-east-1', bucket: 'b', accessKeyId: 'a', secretAccessKey: 's' },
      { backend: 'gdrive', accessToken: 't' },
      { backend: 'onedrive', accessToken: 't' },
      { backend: 'gist', token: 't', gistId: 'g' },
    ]
    for (const cred of unsupported) {
      expect(() => createSyncStore(cred)).toThrow('同步适配器尚未实现')
    }
  })

  it('isVersionedSyncProvider 白名单当前仅 webdav', () => {
    expect(isVersionedSyncProvider('webdav')).toBe(true)
    for (const p of ['s3', 'gdrive', 'onedrive', 'gist'] as const) {
      expect(isVersionedSyncProvider(p)).toBe(false)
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
</multistatus>`
    const refsXml = `<d:multistatus xmlns:d="DAV:">
  <d:response><d:href>/totp-backup.totpbackup.sync/refs/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
  <d:response><d:href>rel.json</d:href><d:propstat><d:prop><d:resourcetype/></d:prop></d:propstat></d:response>
  <d:response><d:href>/totp-backup.totpbackup.sync/revisions/o.json</d:href><d:propstat><d:prop><d:resourcetype/></d:prop></d:propstat></d:response>
</d:multistatus>`
    const urls: string[] = []
    setCloudFetch(async (_label, url, init) => {
      urls.push(url)
      expect(init?.method).toBe('PROPFIND')
      expect((init?.headers as Record<string, string>).Depth).toBe('1')
      if (url.endsWith('/refs/')) return new Response(refsXml, { status: 207 })
      return new Response(rootListXml, { status: 207 })
    })
    const store = createWebdavSyncStore({ backend: 'webdav', serverUrl: 'https://dav.example.com', username: 'u', password: 'p' })
    expect(await store.list('')).toEqual([
      '%zz.json',
      'plain.json',
      'refs/a&b.json',
      'refs/child.json',
      'refs/rel.json',
      'relroot.json',
      'revisions/o.json',
      'rootrel.json',
    ])
    expect(urls).toEqual([
      'https://dav.example.com/totp-backup.totpbackup.sync/',
      'https://dav.example.com/totp-backup.totpbackup.sync/refs/',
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
