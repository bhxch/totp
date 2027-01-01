// packages/core/test/versionedSync/onedriveStore.test.ts
// Task 11：OneDrive（Microsoft Graph）SyncStore 适配器契约（O-01..O-05/O-10/O-12/O-13）与 fake HTTP 行为测试。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CloudHttpError, __resetCloudFetchForTest, isAuthError, setCloudFetch } from '../../src/cloud/backend'
import type { CloudCred, CloudProxy, OneDriveCred } from '../../src/cloud/backend'
import { __resetOAuthCacheForTest } from '../../src/cloud/oauthRefresh'
import { createOneDriveSyncStore, createSyncStore, isVersionedSyncProvider, resolveSyncRoot } from '../../src/cloud/syncStore'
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

const GRAPH = 'https://graph.microsoft.com/v1.0'
const ONEDRIVE_TOKEN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/token'

afterEach(() => {
  __resetCloudFetchForTest()
})

function defaultCred(over: Partial<OneDriveCred> = {}): OneDriveCred {
  return { backend: 'onedrive', accessToken: 'tok', ...over }
}

interface FakeCall extends BaseFakeCall {
  graph: GraphTarget | null
}

interface GraphTarget {
  kind: 'children' | 'content' | 'item'
  segments: string[]
}

interface FakeNode {
  id: string
  name: string
  folder: boolean
  children: Map<string, FakeNode>
  content: Uint8Array | null
}

function decodePath(part: string): string[] {
  return part === '' ? [] : part.split('/').map((segment) => decodeURIComponent(segment))
}

function parseGraphUrl(u: URL): GraphTarget | null {
  if (u.origin !== 'https://graph.microsoft.com') return null
  const base = '/v1.0/me/drive/'
  if (!u.pathname.startsWith(base)) return null
  const rest = u.pathname.slice(base.length)
  if (rest === 'root/children') return { kind: 'children', segments: [] }
  if (!rest.startsWith('root:/')) return null
  const tail = rest.slice('root:/'.length)
  if (tail.endsWith(':/content')) {
    return { kind: 'content', segments: decodePath(tail.slice(0, -':/content'.length)) }
  }
  if (tail.endsWith(':/children')) {
    return { kind: 'children', segments: decodePath(tail.slice(0, -':/children'.length)) }
  }
  if (tail.endsWith(':')) {
    return { kind: 'item', segments: decodePath(tail.slice(0, -1)) }
  }
  return null
}

function itemJson(node: FakeNode): Record<string, unknown> {
  return node.folder
    ? { id: node.id, name: node.name, folder: { childCount: node.children.size } }
    : { id: node.id, name: node.name, file: { mimeType: 'application/octet-stream' } }
}

/** 内存 fake OneDrive：目录树 + path/item 路由 + children 分页（@odata.nextLink）+ 409 冲突 + 404。 */
class FakeOneDrive {
  readonly root: FakeNode = { id: 'root', name: '', folder: true, children: new Map(), content: null }
  calls: FakeCall[] = []
  pageSize: number
  seq = 0
  override: ((call: FakeCall) => Response | null) | null = null
  tokenJson: unknown = { access_token: 'refreshed-token', expires_in: 3600 }
  tokenResponse: (() => Response) | null = null

  constructor(opts: { pageSize?: number } = {}) {
    this.pageSize = opts.pageSize ?? 2
  }

  reset(): void {
    this.root.children.clear()
    this.calls = []
    this.seq = 0
    this.override = null
    this.tokenJson = { access_token: 'refreshed-token', expires_in: 3600 }
    this.tokenResponse = null
  }

  private nextId(): string {
    this.seq += 1
    return `d${String(this.seq).padStart(6, '0')}`
  }

  findFolder(segments: string[]): FakeNode | null {
    let node = this.root
    for (const segment of segments) {
      const child = node.children.get(segment)
      if (child === undefined || !child.folder) return null
      node = child
    }
    return node
  }

  findItem(segments: string[]): FakeNode | null {
    if (segments.length === 0) return this.root
    const parent = this.findFolder(segments.slice(0, -1))
    if (parent === null) return null
    return parent.children.get(segments[segments.length - 1]!) ?? null
  }

  /** 测试预置目录（自动补建父级）；显式 id 仅用于最后一段。 */
  addFolder(path: string, id?: string): FakeNode {
    const segments = path.split('/').filter((s) => s !== '')
    let node = this.root
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i]!
      const existing = node.children.get(segment)
      if (existing !== undefined && existing.folder) {
        node = existing
        continue
      }
      if (existing !== undefined) throw new Error(`路径冲突：${path}`)
      const created: FakeNode = {
        id: i === segments.length - 1 && id !== undefined ? id : this.nextId(),
        name: segment,
        folder: true,
        children: new Map(),
        content: null,
      }
      node.children.set(segment, created)
      node = created
    }
    return node
  }

  /** 测试预置文件（自动补建父目录）。 */
  addFile(path: string, content: Uint8Array, id?: string): FakeNode {
    const segments = path.split('/').filter((s) => s !== '')
    const name = segments.pop()!
    const parent = this.addFolder(segments.join('/'))
    if (parent.children.has(name)) throw new Error(`路径冲突：${path}`)
    const node: FakeNode = { id: id ?? this.nextId(), name, folder: false, children: new Map(), content: content.slice() }
    parent.children.set(name, node)
    return node
  }

  /** 按 Graph 路径查看节点（断言用）。 */
  nodeAt(path: string): FakeNode | null {
    return this.findItem(path.split('/').filter((s) => s !== ''))
  }

  install(): void {
    setCloudFetch(async (label, url, init, proxy) => this.handle(label, url, init, proxy))
  }

  private handle(label: string, url: string, init: RequestInit | undefined, proxy: CloudProxy | undefined): Response {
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
      graph: parseGraphUrl(u),
    }
    this.calls.push(call)
    if (Object.keys(headers).some((name) => /^if-(match|none-match)$/i.test(name))) {
      return new Response('conditional headers rejected', { status: 412 })
    }
    if (this.override !== null) {
      const overridden = this.override(call)
      if (overridden !== null) return overridden
    }
    if (u.origin + u.pathname === ONEDRIVE_TOKEN_URL) {
      if (this.tokenResponse !== null) return this.tokenResponse()
      return jsonRes(this.tokenJson)
    }
    const graph = call.graph
    if (graph === null) throw new Error(`意外请求：${call.method} ${call.url}`)
    if (graph.kind === 'content' && call.method === 'PUT') return this.putContent(graph.segments, call)
    if (graph.kind === 'content' && call.method === 'GET') return this.getContent(graph.segments)
    if (graph.kind === 'children' && call.method === 'GET') return this.listChildren(graph.segments, call)
    if (graph.kind === 'children' && call.method === 'POST') return this.createFolder(graph.segments, call)
    if (graph.kind === 'item' && call.method === 'DELETE') return this.deleteItem(graph.segments)
    if (graph.kind === 'item' && call.method === 'GET') return this.getItem(graph.segments)
    throw new Error(`意外请求：${call.method} ${call.url}`)
  }

  private listChildren(segments: string[], call: FakeCall): Response {
    const folder = this.findFolder(segments)
    if (folder === null) return new Response('not found', { status: 404 })
    const all = [...folder.children.values()]
    let offset = 0
    const token = call.query.$skiptoken
    if (token !== undefined) {
      const matched = /^pg\/(\d+)\+x==$/.exec(token)
      if (matched === null) return new Response('bad token', { status: 400 })
      offset = Number(matched[1])
    }
    const page = all.slice(offset, offset + this.pageSize)
    const nextOffset = offset + this.pageSize
    const body: { value: unknown[]; '@odata.nextLink'?: string } = { value: page.map(itemJson) }
    if (nextOffset < all.length) {
      body['@odata.nextLink'] = `https://graph.microsoft.com${call.path}?$skiptoken=${encodeURIComponent(`pg/${nextOffset}+x==`)}`
    }
    return jsonRes(body)
  }

  private createFolder(segments: string[], call: FakeCall): Response {
    const parent = this.findFolder(segments)
    if (parent === null) return new Response('not found', { status: 404 })
    const body = call.json as { name?: unknown; folder?: unknown } | null
    if (body === null || typeof body.name !== 'string' || body.folder === undefined) {
      return new Response('bad request', { status: 400 })
    }
    if (parent.children.has(body.name)) {
      return jsonRes({ error: { code: 'nameAlreadyExists' } }, 409)
    }
    const node: FakeNode = { id: this.nextId(), name: body.name, folder: true, children: new Map(), content: null }
    parent.children.set(body.name, node)
    return jsonRes(itemJson(node), 201)
  }

  private putContent(segments: string[], call: FakeCall): Response {
    if (segments.length === 0) return new Response('bad request', { status: 400 })
    const parent = this.findFolder(segments.slice(0, -1))
    if (parent === null) return new Response('not found', { status: 404 })
    const name = segments[segments.length - 1]!
    const existing = parent.children.get(name)
    if (existing !== undefined && existing.folder) return new Response('conflict', { status: 409 })
    let node: FakeNode
    let status = 200
    if (existing === undefined) {
      node = { id: this.nextId(), name, folder: false, children: new Map(), content: null }
      parent.children.set(name, node)
      status = 201
    } else {
      node = existing
    }
    node.content = call.body === null ? new Uint8Array() : call.body.slice()
    return jsonRes(itemJson(node), status)
  }

  private getContent(segments: string[]): Response {
    const node = this.findItem(segments)
    if (node === null || node.folder) return new Response('not found', { status: 404 })
    return new Response(node.content === null ? new Uint8Array() : node.content.slice(), { status: 200 })
  }

  private getItem(segments: string[]): Response {
    const node = this.findItem(segments)
    if (node === null) return new Response('not found', { status: 404 })
    return jsonRes(itemJson(node))
  }

  private deleteItem(segments: string[]): Response {
    if (segments.length === 0) return new Response('bad request', { status: 400 })
    const parent = this.findFolder(segments.slice(0, -1))
    if (parent === null) return new Response('not found', { status: 404 })
    const name = segments[segments.length - 1]!
    if (!parent.children.has(name)) return new Response('not found', { status: 404 })
    parent.children.delete(name)
    return new Response(null, { status: 204 })
  }
}

function isUnderOrPrefixOfRoot(segments: string[], rootSegments: string[]): boolean {
  for (let i = 0; i < segments.length; i++) {
    if (i >= rootSegments.length) return true
    if (segments[i] !== rootSegments[i]) return false
  }
  return true
}

function runOneDriveContract(credOver: Partial<OneDriveCred> = {}, fakeOpts: { pageSize?: number } = {}): void {
  const fake = new FakeOneDrive(fakeOpts)
  let cred: OneDriveCred
  let rootSegments: string[] = []
  runStoreContract(() => createSyncStore(cred), {
    beforeEach() {
      fake.reset()
      fake.install()
      cred = defaultCred(credOver)
      rootSegments = resolveSyncRoot(cred).split('/')
    },
    assertWire() {
      expect(fake.calls.length).toBeGreaterThan(0)
      const configured = cred
      for (const call of fake.calls) {
        expect(call.proxy).toEqual(configured.proxy ?? { mode: 'none' })
        expect(call.label).toBe('OneDrive')
        expect(call.headers.Authorization).toBe(`Bearer ${configured.accessToken}`)
        assertNoConditional(call)
        expect(call.graph).not.toBeNull()
        expect(isUnderOrPrefixOfRoot(call.graph!.segments, rootSegments), `${call.method} ${call.url}`).toBe(true)
        if (call.method === 'POST') {
          expect(call.headers['Content-Type']).toBe('application/json')
          const body = call.json as { name?: unknown; folder?: unknown } | null
          expect(typeof body?.name).toBe('string')
          expect(body?.folder).toEqual({})
          expect((body as { '@microsoft.graph.conflictBehavior'?: unknown })['@microsoft.graph.conflictBehavior']).toBe('fail')
        }
        if (call.method === 'PUT') {
          expect(call.graph!.kind).toBe('content')
          expect(call.headers['Content-Type']).toBe('application/octet-stream')
        }
      }
    },
  })
}

// 契约套件 A：默认 objectPath（syncRoot 单段），每页 2 项。
runOneDriveContract({}, { pageSize: 2 })
// 契约套件 B：多级 objectPath + 自定义 proxy，每页 3 项。
runOneDriveContract(
  { objectPath: 'nested/dir/totp-backup.totpbackup', proxy: { mode: 'custom', url: 'http://127.0.0.1:8080' } },
  { pageSize: 3 },
)

describe('OneDrive SyncStore 工厂与 provider 白名单（O-13）', () => {
  it('createSyncStore 分发 onedrive；isVersionedSyncProvider 放行全部五个 provider', () => {
    const store = createSyncStore(defaultCred())
    expect(typeof store.list).toBe('function')
    expect(typeof store.get).toBe('function')
    expect(typeof store.put).toBe('function')
    expect(typeof store.delete).toBe('function')
    const direct = createOneDriveSyncStore(defaultCred())
    expect(typeof direct.list).toBe('function')
    for (const provider of ['webdav', 's3', 'gdrive', 'onedrive', 'gist'] as const) {
      expect(isVersionedSyncProvider(provider)).toBe(true)
    }
    expect(() => createSyncStore({ backend: 'ftp' } as unknown as CloudCred)).toThrow('未知的同步 provider')
  })
})

describe('OneDrive SyncStore 路径映射与协议行为（O-05/O-10）', () => {
  function setup(credOver: Partial<OneDriveCred> = {}, fakeOpts: { pageSize?: number } = {}) {
    const fake = new FakeOneDrive(fakeOpts)
    fake.install()
    const cred = defaultCred(credOver)
    const store = createOneDriveSyncStore(cred)
    return { fake, cred, store, root: resolveSyncRoot(cred) }
  }

  it('O-10 多段 key 自动建目录；POST children / PUT content URL、body 与 header 形状正确', async () => {
    const { fake, store, root } = setup()
    const bytesA = textBytes('alpha')
    await store.put('refs/dev-a.json', bytesA)

    // 逐级建目录：root/children → <root>:/children → <root>/refs:/children → PUT content
    const posts = fake.calls.filter((call) => call.method === 'POST')
    expect(posts).toHaveLength(2)
    expect(posts[0]!.url).toBe(`${GRAPH}/me/drive/root/children`)
    expect(posts[0]!.graph).toEqual({ kind: 'children', segments: [] })
    expect(posts[0]!.headers['Content-Type']).toBe('application/json')
    expect(posts[0]!.headers.Authorization).toBe('Bearer tok')
    expect(posts[0]!.json).toEqual({
      name: root,
      folder: {},
      '@microsoft.graph.conflictBehavior': 'fail',
    })
    expect(posts[1]!.url).toBe(`${GRAPH}/me/drive/root:/${root}:/children`)
    expect(posts[1]!.json).toEqual({
      name: 'refs',
      folder: {},
      '@microsoft.graph.conflictBehavior': 'fail',
    })

    const put = fake.calls.find((call) => call.method === 'PUT')!
    expect(put.url).toBe(`${GRAPH}/me/drive/root:/${root}/refs/dev-a.json:/content`)
    expect(put.graph).toEqual({ kind: 'content', segments: [root, 'refs', 'dev-a.json'] })
    expect(put.headers['Content-Type']).toBe('application/octet-stream')
    expect(put.headers.Authorization).toBe('Bearer tok')
    expect(bytesEqual(put.body, bytesA)).toBe(true)

    const file = fake.nodeAt(`${root}/refs/dev-a.json`)
    expect(file).not.toBeNull()
    expect(file!.folder).toBe(false)
    expect(bytesEqual(file!.content, bytesA)).toBe(true)

    // get 走 content 路径；list 走 children 路径
    fake.calls = []
    expect(bytesEqual(await store.get('refs/dev-a.json'), bytesA)).toBe(true)
    expect(fake.calls[0]!.url).toBe(`${GRAPH}/me/drive/root:/${root}/refs/dev-a.json:/content`)
    expect(fake.calls[0]!.method).toBe('GET')
    expect(fake.calls[0]!.headers.Authorization).toBe('Bearer tok')
    fake.calls = []
    expect(await store.list('')).toEqual(['refs/dev-a.json'])
    expect(fake.calls[0]!.url).toBe(`${GRAPH}/me/drive/root:/${root}:/children`)
    expect(fake.calls[0]!.method).toBe('GET')
    expect(fake.calls[0]!.graph).toEqual({ kind: 'children', segments: [root] })
  })

  it('O-10 多级 key 创建深层目录树；同 key 覆盖 PUT（不再创建目录）；delete 走 item URL', async () => {
    const { fake, store, root } = setup()
    const v1 = textBytes('v1')
    const v2 = textBytes('v2')
    await store.put('deep/a/b/c.rev', v1)
    expect(fake.nodeAt(`${root}/deep/a/b/c.rev`)).not.toBeNull()
    expect(fake.nodeAt(`${root}/deep`)).not.toBeNull()
    expect(fake.nodeAt(`${root}/deep/a`)).not.toBeNull()
    expect(fake.nodeAt(`${root}/deep/a/b`)).not.toBeNull()
    const deepPosts = fake.calls.filter((call) => call.method === 'POST').map((call) => call.url)
    expect(deepPosts).toEqual([
      `${GRAPH}/me/drive/root/children`,
      `${GRAPH}/me/drive/root:/${root}:/children`,
      `${GRAPH}/me/drive/root:/${root}/deep:/children`,
      `${GRAPH}/me/drive/root:/${root}/deep/a:/children`,
    ])

    await store.put('deep/a/b/c.rev', v2)
    expect(bytesEqual(fake.nodeAt(`${root}/deep/a/b/c.rev`)!.content, v2)).toBe(true)
    expect(fake.calls.filter((call) => call.method === 'PUT')).toHaveLength(2)
    // 目录路径缓存：第二次 put 同路径不再逐级 POST children（仍只 4 次建目录请求）
    expect(fake.calls.filter((call) => call.method === 'POST')).toHaveLength(4)

    fake.calls = []
    await store.delete('deep/a/b/c.rev')
    const del = fake.calls.find((call) => call.method === 'DELETE')!
    expect(del.url).toBe(`${GRAPH}/me/drive/root:/${root}/deep/a/b/c.rev:`)
    expect(del.graph).toEqual({ kind: 'item', segments: [root, 'deep', 'a', 'b', 'c.rev'] })
    expect(fake.nodeAt(`${root}/deep/a/b/c.rev`)).toBeNull()
    expect(await store.get('deep/a/b/c.rev')).toBeNull()
    expect(await store.list('deep/')).toEqual([])
    // 删除不存在 key 幂等成功（fake 返回 404）
    await expect(store.delete('deep/a/b/c.rev')).resolves.toBeUndefined()
    await expect(store.delete('missing/x')).resolves.toBeUndefined()
    // 删除后可重新 put
    await store.put('deep/a/b/c.rev', v1)
    expect(bytesEqual(await store.get('deep/a/b/c.rev'), v1)).toBe(true)
  })

  it('O-10 路径逐段编码：允许的特殊字符（空格/中文/+/%/#/&/单引号）往返正确，URL 编码不破坏段边界', async () => {
    // OneDrive 文件名不允许 " * : < > ? / \ |（/ 为路径分隔符），此处只用服务端允许的特殊字符。
    const { fake, store, root } = setup()
    const keys = [
      '中文/标签 名称.json',
      'pct/%2F+plus.json',
      "it's/a'b.json",
      'hash/#q&x.json',
    ]
    const bodies = keys.map((_, i) => textBytes(`body-${i}`))
    for (let i = 0; i < keys.length; i++) await store.put(keys[i]!, bodies[i]!)
    for (let i = 0; i < keys.length; i++) {
      expect(bytesEqual(await store.get(keys[i]!), bodies[i]!), `往返 ${keys[i]}`).toBe(true)
    }
    expect(await store.list('')).toEqual([...keys].sort())
    expect(await store.list('中文/')).toEqual(['中文/标签 名称.json'])
    expect(await store.list('pct/')).toEqual(['pct/%2F+plus.json'])
    expect(await store.list('hash/')).toEqual(['hash/#q&x.json'])

    const putUrls = fake.calls.filter((call) => call.method === 'PUT').map((call) => call.url)
    expect(putUrls).toContain(
      `${GRAPH}/me/drive/root:/${root}/%E4%B8%AD%E6%96%87/%E6%A0%87%E7%AD%BE%20%E5%90%8D%E7%A7%B0.json:/content`,
    )
    expect(putUrls).toContain(`${GRAPH}/me/drive/root:/${root}/pct/%252F%2Bplus.json:/content`)
    expect(putUrls).toContain(`${GRAPH}/me/drive/root:/${root}/hash/%23q%26x.json:/content`)
    // fake 解码后的段保持原样（%2F 未被当成路径分隔符）
    expect(fake.nodeAt(`${root}/pct/%2F+plus.json`)).not.toBeNull()
    expect(fake.nodeAt(`${root}/hash/#q&x.json`)).not.toBeNull()
  })

  it('O-05 objectPath 派生 syncRoot 路径；尾斜杠归一；不同源隔离；旧单对象与其他目录不被触碰', async () => {
    const { fake, store, root } = setup({ objectPath: 'nested/dir/target.totpbackup' })
    const legacy = fake.addFile('nested/dir/target.totpbackup', textBytes('legacy'))
    const outsider = fake.addFile('other/refs/dev-a.json', textBytes('outer'))
    expect(root).toBe('nested/dir/target.totpbackup.sync')
    await store.put('refs/dev-a.json', textBytes('A'))
    expect(fake.nodeAt(`${root}/refs/dev-a.json`)).not.toBeNull()
    expect(bytesEqual(legacy.content, textBytes('legacy'))).toBe(true)
    expect(bytesEqual(outsider.content, textBytes('outer'))).toBe(true)

    const credB = defaultCred({ objectPath: 'nested/dir/other.totpbackup' })
    const storeB = createOneDriveSyncStore(credB)
    await storeB.put('refs/dev-a.json', textBytes('B'))
    expect(bytesEqual(await store.get('refs/dev-a.json'), textBytes('A'))).toBe(true)
    expect(bytesEqual(await storeB.get('refs/dev-a.json'), textBytes('B'))).toBe(true)
    expect(await store.list('')).toEqual(['refs/dev-a.json'])
    expect(await storeB.list('')).toEqual(['refs/dev-a.json'])
    expect(fake.nodeAt('nested/dir/other.totpbackup.sync/refs/dev-a.json')).not.toBeNull()

    // 尾斜杠 objectPath 视为目录意向
    const credTrail = defaultCred({ objectPath: 'trail/' })
    const storeTrail = createOneDriveSyncStore(credTrail)
    expect(resolveSyncRoot(credTrail)).toBe('trail/totp-backup.totpbackup.sync')
    await storeTrail.put('revisions/r1.rev', textBytes('R'))
    expect(await storeTrail.list('revisions/')).toEqual(['revisions/r1.rev'])
    expect(fake.nodeAt('trail/totp-backup.totpbackup.sync/revisions/r1.rev')).not.toBeNull()

    // 删除仅作用于目标路径，不越界删除其他目录同名文件
    await store.delete('refs/dev-a.json')
    expect(await store.get('refs/dev-a.json')).toBeNull()
    expect(bytesEqual(outsider.content, textBytes('outer'))).toBe(true)
    expect(await store.list('other/')).toEqual([])
    expect(await store.list('nested/')).toEqual([])
  })

  it('O-10 children 分页 @odata.nextLink 完整跟随；翻页请求仍带 Bearer 且 nextLink 原样透传', async () => {
    const { fake, store, root } = setup({}, { pageSize: 2 })
    const keys = ['a.json', 'b.json', 'c.json', 'd.json', 'e.json']
    for (const key of keys) await store.put(key, textBytes(key))
    const refKeys = ['refs/1.json', 'refs/2.json', 'refs/3.json']
    for (const key of refKeys) await store.put(key, textBytes(key))

    fake.calls = []
    expect(await store.list('')).toEqual([...keys, ...refKeys].sort())
    const tokenCalls = fake.calls.filter((call) => call.query.$skiptoken !== undefined)
    expect(tokenCalls.length).toBeGreaterThanOrEqual(3)
    expect(tokenCalls.some((call) => call.query.$skiptoken === 'pg/2+x==')).toBe(true)
    expect(tokenCalls.some((call) => call.url.includes('$skiptoken=pg%2F2%2Bx%3D%3D'))).toBe(true)
    for (const call of fake.calls) {
      expect(call.url.startsWith(GRAPH)).toBe(true)
      expect(call.headers.Authorization).toBe('Bearer tok')
      assertNoConditional(call)
    }
    // 前缀过滤不越界
    fake.calls = []
    expect(await store.list('refs/')).toEqual(refKeys.sort())
    expect(await store.list('refs/1')).toEqual(['refs/1.json'])
    expect(await store.list('missing/')).toEqual([])
    expect(fake.calls.every((call) => call.method === 'GET')).toBe(true)
    expect(fake.calls.some((call) => call.graph?.segments.join('/') === `${root}/refs`)).toBe(true)
  })

  it('O-10 分页防护：nextLink 重复/空串/缺 value/无限续页与缺 name 条目容错', async () => {
    const { fake, store, root } = setup()
    const syncFolder = fake.addFolder(root)
    const childrenSegments = [root]

    // 1) nextLink 重复 → 抛错
    let repeatCalls = 0
    fake.override = (call) => {
      if (call.method === 'GET' && call.graph?.kind === 'children' && call.graph.segments.join('/') === childrenSegments.join('/')) {
        repeatCalls++
        return jsonRes({ value: [], '@odata.nextLink': `${GRAPH}/me/drive/root:/${root}:/children?$skiptoken=loop` })
      }
      return null
    }
    await expect(store.list('')).rejects.toThrow('OneDrive 子项分页续传链接重复')
    expect(repeatCalls).toBe(2)

    // 2) 空串 nextLink 视为终止；缺 value 容错；缺 name 条目忽略
    let emptyCalls = 0
    fake.override = (call) => {
      if (call.method === 'GET' && call.graph?.kind === 'children' && call.graph.segments.join('/') === root) {
        emptyCalls++
        return jsonRes({
          value: [
            { id: 'ok', name: 'ok.json', file: {} },
            { id: 'noname', file: {} },
            { id: 'empty', name: '', file: {} },
          ],
          '@odata.nextLink': '',
        })
      }
      return null
    }
    expect(await store.list('')).toEqual(['ok.json'])
    expect(emptyCalls).toBe(1)

    // 3) 缺 value 但带 nextLink 仍续拉；第二页聚合
    let pageCalls = 0
    fake.override = (call) => {
      if (call.method === 'GET' && call.graph?.kind === 'children' && call.graph.segments.join('/') === root) {
        pageCalls++
        if (call.query.$skiptoken === undefined) return jsonRes({ '@odata.nextLink': `${GRAPH}/me/drive/root:/${root}:/children?$skiptoken=two` })
        expect(call.query.$skiptoken).toBe('two')
        return jsonRes({ value: [{ id: 'two', name: 'two.json', file: {} }] })
      }
      return null
    }
    expect(await store.list('')).toEqual(['two.json'])
    expect(pageCalls).toBe(2)
    expect(syncFolder.id).toBeTruthy()

    // 4) 唯一 nextLink 无限续页 → 100 页上限抛错
    let endlessCalls = 0
    fake.override = (call) => {
      if (call.method === 'GET' && call.graph?.kind === 'children' && call.graph.segments.join('/') === root) {
        endlessCalls++
        return jsonRes({ '@odata.nextLink': `${GRAPH}/me/drive/root:/${root}:/children?$skiptoken=tok${endlessCalls}` })
      }
      return null
    }
    await expect(store.list('')).rejects.toThrow('OneDrive 子项分页超过上限')
    expect(endlessCalls).toBe(100)

    // 5) 后续分页页 404 → 不静默截断，按 CloudHttpError 404 抛错（首页 404 仍按缺目录返回 []）
    let tailCalls = 0
    fake.override = (call) => {
      if (call.method === 'GET' && call.graph?.kind === 'children' && call.graph.segments.join('/') === root) {
        tailCalls++
        if (call.query.$skiptoken === undefined) {
          return jsonRes({
            value: [{ id: 'one', name: 'one.json', file: {} }],
            '@odata.nextLink': `${GRAPH}/me/drive/root:/${root}:/children?$skiptoken=second`,
          })
        }
        expect(call.query.$skiptoken).toBe('second')
        return new Response('gone', { status: 404 })
      }
      return null
    }
    let tailErr: unknown = null
    try {
      await store.list('')
    } catch (caught) {
      tailErr = caught
    }
    expect(tailErr).toBeInstanceOf(CloudHttpError)
    expect((tailErr as CloudHttpError).status).toBe(404)
    expect(tailCalls).toBe(2)
  })

  it('O-10 两客户端并发 put 不同 key 于同一新建父目录：409 冲突被容忍，两端均可见可读', async () => {
    const fake = new FakeOneDrive({ pageSize: 2 })
    fake.install()
    const cred = defaultCred()
    const storeA = createOneDriveSyncStore(cred)
    const storeB = createOneDriveSyncStore(cred)
    const bytesA = textBytes('A')
    const bytesB = textBytes('B')
    await Promise.all([storeA.put('shared/a', bytesA), storeB.put('shared/b', bytesB)])

    expect(await storeA.list('shared/')).toEqual(['shared/a', 'shared/b'])
    expect(await storeB.list('shared/')).toEqual(['shared/a', 'shared/b'])
    expect(bytesEqual(await storeA.get('shared/a'), bytesA)).toBe(true)
    expect(bytesEqual(await storeA.get('shared/b'), bytesB)).toBe(true)
    expect(bytesEqual(await storeB.get('shared/a'), bytesA)).toBe(true)
    expect(bytesEqual(await storeB.get('shared/b'), bytesB)).toBe(true)

    // 三客户端并发同父目录不同 key 全部保留
    const stores = [createOneDriveSyncStore(cred), createOneDriveSyncStore(cred), createOneDriveSyncStore(cred)]
    const keys = ['race/x.json', 'race/y.json', 'race/z.json']
    await Promise.all(stores.map((store, i) => store.put(keys[i]!, textBytes(`v${i}`))))
    expect(await stores[0]!.list('race/')).toEqual([...keys].sort())
    for (let i = 0; i < keys.length; i++) {
      expect(bytesEqual(await stores[2]!.get(keys[i]!), textBytes(`v${i}`))).toBe(true)
    }
  })

  it('O-10 409 之外的目录创建错误不吞；list 缺目录返回 []；get 缺文件返回 null', async () => {
    const { fake, store } = setup()
    expect(await store.list('')).toEqual([])
    expect(await store.get('missing.json')).toBeNull()
    fake.override = (call) => {
      if (call.method === 'POST') return new Response('forbidden', { status: 403 })
      return null
    }
    await expect(store.put('a.json', textBytes('a'))).rejects.toThrow('OneDrive 请求失败（HTTP 403）')
    expect(fake.calls.filter((call) => call.method === 'POST')).toHaveLength(1)
    // 失败目录不记入缓存：解除故障后重试仍会重新创建目录并成功
    fake.override = null
    await store.put('a.json', textBytes('a'))
    expect(fake.calls.filter((call) => call.method === 'POST')).toHaveLength(2) // 失败 1 次 + 重试补齐 syncRoot 目录 1 次
    expect(bytesEqual(await store.get('a.json'), textBytes('a'))).toBe(true)
  })

  it('O-10 目录路径缓存：同目录新 key 零建目录 POST；新子目录只补建缺失层', async () => {
    const { fake, store, root } = setup()
    await store.put('deep/a/b/c.rev', textBytes('c'))
    expect(fake.calls.filter((call) => call.method === 'POST')).toHaveLength(4)
    fake.calls = []
    await store.put('deep/a/b/d.rev', textBytes('d'))
    expect(fake.calls.filter((call) => call.method === 'POST')).toHaveLength(0)
    await store.put('deep/a/b/newdir/e.rev', textBytes('e'))
    const newDirPosts = fake.calls.filter((call) => call.method === 'POST')
    expect(newDirPosts).toHaveLength(1)
    expect(newDirPosts[0]!.json).toEqual({
      name: 'newdir',
      folder: {},
      '@microsoft.graph.conflictBehavior': 'fail',
    })
    expect(await store.list('deep/a/b/')).toEqual(['deep/a/b/c.rev', 'deep/a/b/d.rev', 'deep/a/b/newdir/e.rev'])
    expect(bytesEqual(await store.get('deep/a/b/newdir/e.rev'), textBytes('e'))).toBe(true)
    expect(fake.nodeAt(`${root}/deep/a/b/newdir/e.rev`)).not.toBeNull()
  })

  it('key/prefix 校验：非法值零请求；合法边界（空 prefix/尾斜杠/含 .. 字符）正常工作', async () => {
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
  })
})

describe('OneDrive SyncStore 错误语义、代理与 OAuth 回归（O-12）', () => {
  function setup(credOver: Partial<OneDriveCred> = {}, fakeOpts: { pageSize?: number } = {}) {
    const fake = new FakeOneDrive(fakeOpts)
    fake.install()
    const cred = defaultCred(credOver)
    const store = createOneDriveSyncStore(cred)
    return { fake, cred, store }
  }

  it('O-12 401/403/503 抛带数字 status 的 CloudHttpError，isAuthError 可判', async () => {
    for (const status of [401, 403, 503]) {
      const fake = new FakeOneDrive()
      fake.override = () => new Response(`err${status}`, { status })
      fake.install()
      const store = createOneDriveSyncStore(defaultCred())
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
        expect((err as Error).message).toContain(`OneDrive 请求失败（HTTP ${status}）`)
      }
      expect(fake.calls).toHaveLength(4)
    }
  })

  it('O-12 404 语义：get→null、delete→success、list 缺根→[]、put 任何 404 按错误处理', async () => {
    const { fake, store } = setup()
    fake.override = (call) => {
      if (call.method === 'GET' && call.graph?.kind === 'content') return new Response('gone', { status: 404 })
      if (call.method === 'DELETE') return new Response('gone', { status: 404 })
      if (call.method === 'GET' && call.graph?.kind === 'children') return new Response('gone', { status: 404 })
      if (call.method === 'POST') return new Response('gone', { status: 404 })
      return null
    }
    expect(await store.get('a.json')).toBeNull()
    expect(await store.delete('a.json')).toBeUndefined()
    expect(await store.list('')).toEqual([])
    let err: unknown
    try {
      await store.put('x.json', textBytes('x'))
    } catch (caught) {
      err = caught
    }
    expect(err).toBeInstanceOf(CloudHttpError)
    expect((err as CloudHttpError).status).toBe(404)
    expect((err as Error).message).toContain('OneDrive 请求失败（HTTP 404）')
    expect(fake.calls).toHaveLength(4)
    expect(fake.calls.every((call) => call.method !== 'PUT')).toBe(true)
  })

  it('O-12 网络失败错误仅含 host+pathname，不含 query/token；CORS 与超时分支', async () => {
    const fake = new FakeOneDrive()
    fake.override = () => {
      throw new TypeError('fetch failed')
    }
    fake.install()
    const cred = defaultCred({ objectPath: 'dir/target.totpbackup' })
    const store = createOneDriveSyncStore(cred)
    let err: Error | null = null
    try {
      await store.list('refs/')
    } catch (caught) {
      err = caught as Error
    }
    expect(err).not.toBeNull()
    expect(err!.message).toContain('OneDrive 网络请求失败：fetch failed')
    expect(err!.message).toContain('请检查服务端 CORS 配置')
    expect(err!.message).toContain('graph.microsoft.com/v1.0/me/drive/root:/dir/target.totpbackup.sync:')
    expect(err!.message).not.toContain('?')
    expect(err!.message).not.toContain('tok')

    fake.override = () => {
      throw new Error('request timed out')
    }
    let timeoutErr: Error | null = null
    try {
      await store.put('refs/a.json', textBytes('a'))
    } catch (caught) {
      timeoutErr = caught as Error
    }
    expect(timeoutErr!.message).toContain('OneDrive 网络请求失败：request timed out')
    expect(timeoutErr!.message).toContain('graph.microsoft.com/v1.0/me/drive/')
    expect(timeoutErr!.message).not.toContain('CORS')
  })

  it('O-12 cred.proxy 经 cloudFetch 透传到注入层；全部方法均无条件下头', async () => {
    const proxy: CloudProxy = { mode: 'custom', url: 'socks5h://127.0.0.1:7890' }
    const { fake, store } = setup({ proxy })
    await store.put('k.json', textBytes('v'))
    expect(bytesEqual(await store.get('k.json'), textBytes('v'))).toBe(true)
    expect(await store.list('')).toEqual(['k.json'])
    await store.delete('k.json')
    expect(fake.calls.length).toBeGreaterThanOrEqual(4)
    expect(fake.calls.every((call) => call.proxy === proxy)).toBe(true)
    for (const call of fake.calls) {
      assertNoConditional(call)
      expect(call.headers.Authorization).toBe('Bearer tok')
    }
  })

  describe('OAuth 刷新回归（cred.oauth）', () => {
    const OAUTH = { clientId: 'cid-1', clientSecret: 'sec-1', refreshToken: 'rtok-1' }

    beforeEach(() => {
      __resetOAuthCacheForTest()
    })

    it('请求 401 且带 oauth → POST token 端点刷新并重试一次', async () => {
      const fake = new FakeOneDrive()
      fake.tokenJson = { access_token: 'ms-newtok', expires_in: 3600 }
      let apiCalls = 0
      const apiAuths: string[] = []
      fake.override = (call) => {
        if (call.label === 'OneDrive') {
          apiCalls++
          apiAuths.push(call.headers.Authorization ?? '')
          if (apiCalls === 1) return new Response('unauthorized', { status: 401 })
        }
        return null
      }
      fake.install()
      const store = createOneDriveSyncStore(defaultCred({ accessToken: 'stale', oauth: OAUTH }))
      expect(await store.get('missing.json')).toBeNull()
      expect(apiAuths).toEqual(['Bearer stale', 'Bearer ms-newtok'])
      const tokenCalls = fake.calls.filter((call) => call.label === 'oauth')
      expect(tokenCalls).toHaveLength(1)
      expect(tokenCalls[0]!.url).toBe(ONEDRIVE_TOKEN_URL)
      expect(tokenCalls[0]!.method).toBe('POST')
      const tokenBody = tokenCalls[0]!.body
      expect(tokenBody).not.toBeNull()
      const form = new URLSearchParams(new TextDecoder().decode(tokenBody!))
      expect(form.get('grant_type')).toBe('refresh_token')
      expect(form.get('client_id')).toBe('cid-1')
      expect(form.get('client_secret')).toBe('sec-1')
      expect(form.get('refresh_token')).toBe('rtok-1')
      // 刷新后的 token 进入后续新请求
      fake.calls = []
      expect(await store.list('')).toEqual([])
      expect(fake.calls.every((call) => call.headers.Authorization === 'Bearer ms-newtok')).toBe(true)
    })

    it('刷新响应含轮转 refresh_token → 经 opts.onCredChange 上抛合并凭据；未传回调时安全丢弃', async () => {
      const fake = new FakeOneDrive()
      fake.tokenJson = { access_token: 'ms-newtok', refresh_token: 'rtok-2', expires_in: 3600 }
      let apiCalls = 0
      fake.override = (call) => {
        if (call.label === 'OneDrive') {
          apiCalls++
          if (apiCalls === 1) return new Response('unauthorized', { status: 401 })
        }
        return null
      }
      fake.install()
      const onCredChange = vi.fn()
      const store = createOneDriveSyncStore(defaultCred({ accessToken: 'stale', oauth: OAUTH }), { onCredChange })
      expect(await store.get('missing.json')).toBeNull()
      expect(onCredChange).toHaveBeenCalledOnce()
      expect(onCredChange).toHaveBeenCalledWith({
        backend: 'onedrive',
        accessToken: 'stale',
        oauth: { clientId: 'cid-1', clientSecret: 'sec-1', refreshToken: 'rtok-2' },
      })
      expect(JSON.stringify(onCredChange.mock.calls[0]![0])).not.toContain('rtok-1')

      // 未提供 onCredChange：刷新照常成功，轮转字段安全丢弃（不抛错）
      __resetOAuthCacheForTest()
      const bareFake = new FakeOneDrive()
      bareFake.tokenJson = { access_token: 'ms-bare', refresh_token: 'rtok-3', expires_in: 3600 }
      let bareCalls = 0
      bareFake.override = (call) => {
        if (call.label === 'OneDrive') {
          bareCalls++
          if (bareCalls === 1) return new Response('unauthorized', { status: 401 })
        }
        return null
      }
      bareFake.install()
      const bare = createOneDriveSyncStore(defaultCred({ accessToken: 'stale', oauth: OAUTH }))
      expect(await bare.get('missing.json')).toBeNull()
      expect(bareFake.calls.filter((call) => call.label === 'oauth')).toHaveLength(1)
    })

    it('重试仍 401 → CloudHttpError 401（API 两次/token 一次）；无 oauth → 401 直接抛', async () => {
      const fake = new FakeOneDrive()
      fake.override = (call) => (call.label === 'OneDrive' ? new Response('no', { status: 401 }) : null)
      fake.install()
      const store = createOneDriveSyncStore(defaultCred({ accessToken: 'stale', oauth: OAUTH }))
      const err = await store.get('x').then(() => null, (caught: unknown) => caught)
      expect(err).toBeInstanceOf(CloudHttpError)
      expect((err as CloudHttpError).status).toBe(401)
      expect(isAuthError(err)).toBe(true)
      expect(fake.calls.filter((call) => call.label === 'OneDrive')).toHaveLength(2)
      expect(fake.calls.filter((call) => call.label === 'oauth')).toHaveLength(1)

      __resetOAuthCacheForTest()
      const directFake = new FakeOneDrive()
      directFake.override = () => new Response('no', { status: 401 })
      directFake.install()
      const noOauth = createOneDriveSyncStore(defaultCred({ accessToken: 'stale' }))
      await expect(noOauth.get('x')).rejects.toThrow('OneDrive 请求失败（HTTP 401）')
      expect(directFake.calls.filter((call) => call.label === 'OneDrive')).toHaveLength(1)
      expect(directFake.calls.filter((call) => call.label === 'oauth')).toHaveLength(0)
    })

    it('刷新失败：token 4xx → 结构化 401（isAuthError 真）；5xx → 普通 Error（isAuthError 假）', async () => {
      const fake = new FakeOneDrive()
      fake.tokenResponse = () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })
      fake.override = (call) => (call.label === 'OneDrive' ? new Response('no', { status: 401 }) : null)
      fake.install()
      const store = createOneDriveSyncStore(defaultCred({ accessToken: 'stale', oauth: OAUTH }))
      const err = await store.get('x').then(() => null, (caught: unknown) => caught)
      expect(isAuthError(err)).toBe(true)
      expect((err as Error).message).toContain('（HTTP 401）')
      expect(fake.calls.filter((call) => call.label === 'OneDrive')).toHaveLength(1)
      expect(fake.calls.filter((call) => call.label === 'oauth')).toHaveLength(1)

      __resetOAuthCacheForTest()
      const fake502 = new FakeOneDrive()
      fake502.tokenResponse = () => new Response('upstream error', { status: 502 })
      fake502.override = (call) => (call.label === 'OneDrive' ? new Response('no', { status: 401 }) : null)
      fake502.install()
      const store502 = createOneDriveSyncStore(defaultCred({ accessToken: 'stale', oauth: OAUTH }))
      const err502 = await store502.get('x').then(() => null, (caught: unknown) => caught)
      expect(err502).toBeInstanceOf(Error)
      expect(err502).not.toBeInstanceOf(CloudHttpError)
      expect(isAuthError(err502)).toBe(false)
      expect((err502 as Error).message).toContain('OneDrive OAuth 刷新服务暂时不可用（HTTP 502）')
      expect(fake502.calls.filter((call) => call.label === 'OneDrive')).toHaveLength(1)
    })
  })
})
